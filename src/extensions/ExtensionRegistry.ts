import type {
  ActiveExtensionDescriptor,
  ExtensionDescriptor,
  ExtensionLifecycleContext,
  ExtensionKind,
} from './types';

/**
 * Internal representation of a descriptor stack for a given id.
 */
interface DescriptorStackEntry<TPayload> {
  descriptors: ActiveExtensionDescriptor<TPayload>[];
  nextStackIndex: number;
  active?: ActiveExtensionDescriptor<TPayload>;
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
    const undo = () => this.removeDescriptor(activeDescriptor, context);

    const nextActive = this.computeActive(stack);
    if (prevActive !== nextActive) {
      try {
        await prevActive?.onDeactivate?.(context ?? {});
        await nextActive?.onActivate?.(context ?? {});
      } catch (error) {
        // The caller has no undo handle yet. Keep the original hook failure.
        await undo().catch(() => undefined);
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
   */
  public async unregister(id: string, context?: ExtensionLifecycleContext): Promise<boolean> {
    const active = this.getActive(id);
    if (!active) return false;
    await this.removeDescriptor(active, context);
    return true;
  }

  /** Removes one registration by identity. Only removing the winner changes lifecycle state. */
  private async removeDescriptor(
    descriptor: ActiveExtensionDescriptor<TPayload>,
    context?: ExtensionLifecycleContext,
  ): Promise<void> {
    const stack = this.stacks.get(descriptor.id);
    if (!stack) return;
    const index = stack.descriptors.indexOf(descriptor);
    if (index < 0) return;

    // During a failed activation the cache still points at the guard we just switched off.
    const wasActive = this.computeActive(stack) === descriptor;
    stack.descriptors.splice(index, 1);
    const nextActive = this.computeActive(stack);
    stack.active = nextActive;
    if (!nextActive) this.stacks.delete(descriptor.id);
    if (!wasActive) return;

    try {
      await descriptor.onDeactivate?.(context ?? {});
    } finally {
      if (nextActive && this.getActive(descriptor.id) === nextActive) {
        await nextActive.onActivate?.(context ?? {});
      }
    }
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
   * Clears all stacks, calling deactivate hooks for active descriptors.
   */
  public async clear(context?: ExtensionLifecycleContext): Promise<void> {
    for (const [id] of this.stacks) {
      await this.removeStack(id, context);
    }
    this.stacks.clear();
  }

  private getOrCreateStack(id: string): DescriptorStackEntry<TPayload> {
    const existing = this.stacks.get(id);
    if (existing) {
      return existing;
    }
    const entry: DescriptorStackEntry<TPayload> = { descriptors: [], nextStackIndex: 0 };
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
