/** The typed error of the pure `docker` argument builders (ADR-0041 §3, ADR-0045). */

export type DockerArgvErrorCode =
  | 'invalid-image'
  | 'invalid-name'
  | 'invalid-label'
  | 'invalid-path'
  | 'invalid-user'
  | 'invalid-limits'
  | 'invalid-network'
  | 'invalid-argv'
  | 'invalid-cache';

export class DockerArgvError extends Error {
  override readonly name = 'DockerArgvError';
  readonly code: DockerArgvErrorCode;
  constructor(code: DockerArgvErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
