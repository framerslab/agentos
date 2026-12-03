/** Resolve the worker's native ONNX binding without changing the host's module resolution. */
import type { ResolveHook } from 'node:module';

/** Transformers.js 3.x pins a binding that predates multi-environment support. @internal */
export const resolve: ResolveHook = (specifier, context, nextResolve) => {
  if (specifier === 'onnxruntime-node') {
    return nextResolve('onnxruntime-node-rerank', { ...context, parentURL: import.meta.url });
  }
  return nextResolve(specifier, context);
};
