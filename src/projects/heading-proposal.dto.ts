import type { ProjectRevisionReferenceDTO } from './repository.dto';

export const HEADING_PROPOSAL_ROUTE = '/c-test/web-page/v2/proposals/hero-heading-v1';
export const HEADING_PROPOSAL_PROFILE = 'zarya.pilot.hero-heading.proposal/v1';
export const HEADING_PROPOSAL_FIELD = '/hero/heading';
export const HEADING_PROPOSAL_EXAMPLE = 'Предложи новый заголовок';
export const HEADING_PROMPT_LIMIT = 120;
export const HEADING_PROPOSAL_MAX_BYTES = 2048;
export const HEADING_APPLY = 'apply-hero-heading-v1';
export const HEADING_APPLY_PROFILE = 'zarya.pilot.hero-heading.approval/v1';
export const HEADING_APPLY_MAX_BYTES = 4096;

export type HeadingProposalPin = {
  readonly projectRevision: ProjectRevisionReferenceDTO;
  readonly documentId: string;
  readonly documentRevisionId: string;
  readonly sha256: string;
};

export type HeadingProposal = {
  readonly kind: 'proposal';
  readonly pin: HeadingProposalPin;
  readonly contract: '0.1' | '0.2';
  readonly validation: 'passed';
  readonly scopeDiff: { readonly path: typeof HEADING_PROPOSAL_FIELD; readonly before: string; readonly after: string };
};

export type HeadingApproval = HeadingProposal & {
  readonly expiresAt: number;
  readonly candidateSha256: string;
  readonly nonce: string;
};
