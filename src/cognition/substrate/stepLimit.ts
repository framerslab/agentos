/** A host's step limit, or undefined when it is not a whole number of 1 or more. @internal */
export function stepLimitOrUnset(value: number | undefined): number | undefined {
  return Number.isInteger(value) && value! >= 1 ? value : undefined;
}

/** The turn's number of model steps: the GMI's own, five when unset, which a request can lower and never raise. @internal */
export function turnStepLimit(configured = 5, requested?: number): number {
  return Math.min(configured, stepLimitOrUnset(requested) ?? configured);
}
