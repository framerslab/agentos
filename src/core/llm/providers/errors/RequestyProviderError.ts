// File: backend/agentos/core/llm/providers/errors/RequestyProviderError.ts
/**
 * @fileoverview Defines a custom error class for Requesty-specific provider errors.
 * This extends the base {@link ProviderError} to include details specific to Requesty API interactions.
 * @module backend/agentos/core/llm/providers/errors/RequestyProviderError
 * @see {@link ProviderError}
 */

import { ProviderError } from './ProviderError';

/**
 * @deprecated Nothing in AgentOS throws this class. RequestyProvider throws OpenAIProviderError.
 * This export remains available to callers that import it.
 */
export class RequestyProviderError extends ProviderError {
  /** HTTP status code from the API response (e.g., 400, 401, 429, 500). */
  public readonly httpStatus?: number;

  /** Requesty specific error type, if available from the response. */
  public readonly requestyErrorType?: string;

  /**
   * Creates an instance of RequestyProviderError.
   * @param {string} message - A human-readable description of the error.
   * @param {string} code - A unique AgentOS internal code identifying the type of error (e.g., 'API_REQUEST_FAILED', 'INVALID_ROUTE').
   * @param {number} [httpStatus] - HTTP status code from the API response.
   * @param {string} [requestyErrorType] - Requesty specific error type.
   * @param {unknown} [details] - Optional underlying error object or additional context from Requesty.
   */
  constructor(
    message: string,
    code: string,
    httpStatus?: number,
    requestyErrorType?: string,
    details?: unknown
  ) {
    super(message, code, 'requesty', details); // ProviderId is 'requesty'
    this.name = 'RequestyProviderError';
    this.httpStatus = httpStatus;
    this.requestyErrorType = requestyErrorType;

    Object.setPrototypeOf(this, RequestyProviderError.prototype);
  }
}
