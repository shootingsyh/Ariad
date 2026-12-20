// External provider: a deliberately fake execution provider. It accepts
// a dispatch and then does nothing - poll reports RUNNING forever - so
// the task parks in WORKING awaiting an operator submission through
// `project external-submit`. Used when the artist role is bound to an
// external/<name> ref: the operator (a human or an outside agent)
// produces the art with whatever tools they like, and Ariad keeps the
// scheduling, contract, and review flow. No local GPU, no media
// residency window, no session.
export const EXTERNAL_PROVIDER_ID = 'external';

export function isExternalModelRef(ref) {
  return typeof ref === 'string' && ref.trim().startsWith('external/');
}

export class ExternalProvider {
  constructor({ id = EXTERNAL_PROVIDER_ID } = {}) {
    this.id = id;
  }

  async start(spec) {
    return { externalId: `external:${spec.attemptId ?? `${spec.projectId}:${spec.taskId}`}` };
  }

  async poll() {
    return { state: 'RUNNING' };
  }

  async cancel() {
    return { state: 'CANCELLED' };
  }
}
