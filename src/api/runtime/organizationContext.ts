import { GMIError, GMIErrorCode } from '../../core/utils/errors.js';
import type { AgentOSTenantRoutingConfig } from '../types/OrchestratorConfig';

function normalizeOrganizationId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** Apply the same organization default and isolation checks to turns and workflow starts. */
export function resolveOrganizationContext(
  tenantConfig: AgentOSTenantRoutingConfig | undefined,
  inputOrganizationId: unknown
): string | undefined {
  const inbound = normalizeOrganizationId(inputOrganizationId);
  if (tenantConfig?.mode === 'single_tenant') {
    const fallback = normalizeOrganizationId(tenantConfig.defaultOrganizationId);
    if (tenantConfig.strictOrganizationIsolation && inbound && fallback && inbound !== fallback) {
      throw new GMIError(
        `organizationId '${inbound}' does not match configured single-tenant org '${fallback}'.`,
        GMIErrorCode.VALIDATION_ERROR,
        {
          mode: tenantConfig.mode,
          inboundOrganizationId: inbound,
          configuredOrganizationId: fallback,
        }
      );
    }
    const resolved = inbound ?? fallback;
    if (tenantConfig.strictOrganizationIsolation && !resolved) {
      throw new GMIError(
        'Single-tenant mode requires an organizationId or tenantRouting.defaultOrganizationId.',
        GMIErrorCode.VALIDATION_ERROR,
        { mode: tenantConfig.mode }
      );
    }
    return resolved;
  }

  return inbound;
}
