import { ServiceUnavailableException } from '@nestjs/common';

/** A safe, retryable capacity signal for API consumers. */
export class ModelOverloadedException extends ServiceUnavailableException {
  constructor() {
    super('LLM_OVERLOADED');
  }
}
