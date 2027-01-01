import type {
  ActiveExtensionDescriptor,
  ExtensionDescriptor,
  ExtensionLifecycleContext,
  ExtensionKind,
} from './types';
import { listedErrorFields, safePath } from '../core/logging/events';
import { moduleLogger } from '../core/logging/loggerFactory';
import { createContentSafeConsole } from '../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('extensions');

const log = moduleLogger('extensions', 'library');

/**
 * Internal representation of a descriptor stack for a given id.
 */
interface DescriptorStackEntry<TPayload> {
  descriptors: ActiveExtensionDescriptor<TPayload>[];
  nextStackIndex: number;
  active?: ActiveExtensionDescriptor<TPayload>;
  /** Registrations whose own hooks are running. Each settles the id itself when they are done. */
  starting: Set<ActiveExtensionDescriptor<TPayload>>;
}

/**
 * Maintains layered stacks of descriptors for a particular extension kind.
 * New registrations push onto the stack, allowing later descriptors to
 * override earlier ones while maintaining history for fallbacks or debugging.
 * A pack can undo its own registrations without disturbing other entries.
 */
export class ExtensionRegistry<TPayload = unknown> {
  private readonly stacks: Map<string, DescriptorStackEntry<TPayload>> = new Map();
  private readonly registerListeners: Array<
    (descriptor: ActiveExtensionDescriptor<TPayload>) => void
  > = [];

  constructor(private readonly kind: ExtensionKind) {}

  /**
   * Calls `listener` after every successful `register`, whoever made it: a
   * direct registration through `ToolExecutor`, or an extension pack
   * registering a descriptor. Returns a function that removes the listener.
   */
  public onRegister(
    listener: (descriptor: ActiveExtensionDescriptor<TPayload>) => void,
  ): () => void {
    this.registerListeners.push(listener);
    return () => {
      const index = this.registerListeners.indexOf(listener);
      if (index >= 0) {
        this.registerListeners.splice(index, 1);
      }
    };
  }

  /**
   * Registers a descriptor, activating it if it wins by priority and insertion order.
   * A failed activation leaves no entry in the stack.
   */
  public async register(
    descriptor: ExtensionDescriptor<TPayload>,
    context?: ExtensionLifecycleContext,
  ): Promise<void> {
    await this.registerWithUndo(descriptor, context);
  }

  /**
   * Registers a descriptor and returns a function that removes this exact entry,
   * even if another registration holds the same id when a pack rolls back.
   * @internal
   */
  public async registerWithUndo(
    descriptor: ExtensionDescriptor<TPayload>,
    context?: ExtensionLifecycleContext,
  ): Promise<() => Promise<void>> {
    const stack = this.getOrCreateStack(descriptor.id);
    const resolvedPriority = descriptor.priority ?? 0;
    const prevActive = stack.active ?? this.computeActive(stack);
    const activeDescriptor: ActiveExtensionDescriptor<TPayload> = {
      ...descriptor,
      resolvedPriority,
      stackIndex: stack.nextStackIndex++,
    };

    stack.descriptors.push(activeDescriptor);
    const undo = async () => {
      await this.removeDescriptor(activeDescriptor, context);
    };

    const nextActive = this.computeActive(stack);
    if (nextActive && prevActive !== nextActive) {
      stack.starting.add(nextActive);
      try {
        await prevActive?.onDeactivate?.(context ?? {});
        await nextActive.onActivate?.(context ?? {});
        stack.starting.delete(nextActive);
      } catch (error) {
        stack.starting.delete(nextActive);
        // The caller has no undo handle yet. It gets the original hook failure; one during the undo is logged.
        await undo().catch((undoError) => {
          log.warn('extension.cleanup_failed', { stage: 'descriptor', id: safePath(descriptor.id), ...listedErrorFields(undoError) });
        });
        throw error;
      }
    }

    // Read the stack again: a registration under the same id that completed
    // while the hooks above were awaited may have pushed a newer descriptor,
    // which must stay active.
    stack.active = this.computeActive(stack);

    for (const listener of [...this.registerListeners]) {
      try {
        listener(activeDescriptor);
      } catch (error) {
        // A listener's failure must not fail the registration it observes.
        console.warn('[ExtensionRegistry] a registration listener threw:', error);
      }
    }
    return undo;
  }

  /**
   * Removes the active descriptor for an id and activates the next one by priority.
   * False when nothing is registered under the id, or its removal is already under way.
   */
  public async unregister(id: string, context?: ExtensionLifecycleContext): Promise<boolean> {
    const active = this.getActive(id);
    return active ? this.removeDescriptor(active, context) : false;
  }

  /**
   * Removes one registration by identity; false when it is already gone. Only
   * removing the winner runs hooks. Whoever held the id keeps it until they have
   * run, so a tool being replaced can still be found while it shuts down.
   *
   * An earlier registration holds the id again only once its `onActivate` has
   * succeeded. One that throws is removed as well, and the one below it is
   * tried: a guard that did not come back never reads as active. Every hook
   * runs before the first failure is thrown.
   */
  private async removeDescriptor(
    descriptor: ActiveExtensionDescriptor<TPayload>,
    context?: ExtensionLifecycleContext,
  ): Promise<boolean> {
    const stack = this.stacks.get(descriptor.id);
    if (!stack?.descriptors.includes(descriptor)) return false;

    // After a failed activation `stack.active` is still the previous winner, so work the winner out.
    const wasWinner = this.computeActive(stack) === descriptor;
    const without = (gone: ActiveExtensionDescriptor<TPayload>) => {
      stack.descriptors = stack.descriptors.filter((entry) => entry !== gone);
    };
    without(descriptor);
    if (!wasWinner) return true;

    const holder = stack.active;
    const failures: unknown[] = [];
    try {
      await descriptor.onDeactivate?.(context ?? {});
    } catch (error) {
      failures.push(error);
    }

    // A registration that completed during a hook holds the id by now, and ran its own hooks. A cleared stack is nobody's.
    while (stack.active === holder && this.stacks.get(descriptor.id) === stack) {
      const next = this.computeActive(stack);
      // One that is still in its own registration's hooks is not started a second time.
      if (next && stack.starting.has(next)) break;
      try {
        await next?.onActivate?.(context ?? {});
      } catch (error) {
        failures.push(error);
        without(next!);
        continue;
      }
      // One that was itself removed while it came back does not hold the id: the one below it is tried.
      if (next && !stack.descriptors.includes(next)) continue;
      if (stack.active === holder) stack.active = next;
      break;
    }
    if (stack.descriptors.length === 0 && this.stacks.get(descriptor.id) === stack) {
      this.stacks.delete(descriptor.id);
    }
    if (failures.length > 0) throw failures[0];
    return true;
  }

  /**
   * Returns the active descriptor for the provided id.
   */
  public getActive(id: string): ActiveExtensionDescriptor<TPayload> | undefined {
    const stack = this.stacks.get(id);
    return stack?.active ?? (stack ? this.computeActive(stack) : undefined);
  }

  /**
   * Lists all currently active descriptors for this registry.
   */
  public listActive(): ActiveExtensionDescriptor<TPayload>[] {
    const result: ActiveExtensionDescriptor<TPayload>[] = [];
    for (const entry of this.stacks.values()) {
      const active = entry.active ?? this.computeActive(entry);
      if (active) {
        entry.active = active;
        result.push(active);
      }
    }
    return result;
  }

  /**
   * Returns the full stack history for a descriptor id.
   */
  public listHistory(id: string): ActiveExtensionDescriptor<TPayload>[] {
    const stack = this.stacks.get(id);
    if (!stack) {
      return [];
    }
    // History is ordered by insertion (stackIndex ascending) for debuggability.
    return [...stack.descriptors].sort((a, b) => a.stackIndex - b.stackIndex);
  }

  /**
   * Clears all stacks, calling deactivate hooks for active descriptors. Every
   * hook runs, and the first failure is thrown at the end.
   */
  public async clear(context?: ExtensionLifecycleContext): Promise<void> {
    const failures: unknown[] = [];
    // The live map: what a hook registers meanwhile is stopped too.
    for (const id of this.stacks.keys()) {
      try {
        await this.removeStack(id, context);
      } catch (error) {
        failures.push(error);
      }
    }
    this.stacks.clear();
    if (failures.length > 0) throw failures[0];
  }

  private getOrCreateStack(id: string): DescriptorStackEntry<TPayload> {
    const existing = this.stacks.get(id);
    if (existing) {
      return existing;
    }
    const entry: DescriptorStackEntry<TPayload> = { descriptors: [], nextStackIndex: 0, starting: new Set() };
    this.stacks.set(id, entry);
    return entry;
  }

  private async removeStack(id: string, context?: ExtensionLifecycleContext): Promise<void> {
    const stack = this.stacks.get(id);
    if (!stack) {
      return;
    }
    const active = stack.active ?? this.computeActive(stack);
    if (active) {
      await active.onDeactivate?.(context ?? {});
    }
    this.stacks.delete(id);
  }

  private computeActive(
    stack: DescriptorStackEntry<TPayload>,
  ): ActiveExtensionDescriptor<TPayload> | undefined {
    let active: ActiveExtensionDescriptor<TPayload> | undefined;
    for (const descriptor of stack.descriptors) {
      if (!active) {
        active = descriptor;
        continue;
      }
      if (descriptor.resolvedPriority > active.resolvedPriority) {
        active = descriptor;
        continue;
      }
      if (
        descriptor.resolvedPriority === active.resolvedPriority &&
        descriptor.stackIndex > active.stackIndex
      ) {
        active = descriptor;
      }
    }
    return active;
  }
}
