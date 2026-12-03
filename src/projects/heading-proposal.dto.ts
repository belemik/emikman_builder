import type { ProjectRevisionReferenceDTO } from './repository.dto';

export const HEADING_PROPOSAL_ROUTE = '/c-test/web-page/v2/proposals/hero-heading-v1';
export const HEADING_PROPOSAL_PROFILE = 'zarya.pilot.hero-heading.proposal/v1';
export const HEADING_BUDGET_PROFILE = 'zarya.pilot.hero-heading.fake-budget/v1';
export const HEADING_BUDGET_STATUS_ROUTE = '/c-test/web-page/v2/proposals/hero-heading-status-v1';
export const HEADING_BUDGET_STATUS_PROFILE = 'zarya.pilot.hero-heading.fake-budget-status/v1';

export function isHeadingOperationId(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
}

export type HeadingBudgetStatus =
  | { readonly state: 'NONE' | 'UNKNOWN' | 'BLOCKED' | 'NOT_ADMITTED' }
  | { readonly state: 'SETTLED' | 'RELEASED'; readonly units: number };

export type HeadingBudgetSnapshot = {
  readonly status: HeadingBudgetStatus;
  readonly quote: {
    readonly reserveUnits: number;
    readonly reserveAvailable: boolean;
    readonly heldUnits: number;
  };
};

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
