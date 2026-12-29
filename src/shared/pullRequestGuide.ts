import type { RemarkCode } from './pullRequestRemarks'

/** The most steps a guide has. */
export const GUIDE_MAX_STEPS = 8

/** A few lines of the pull request's diff that a step points at, copied from the diff itself. */
export interface GuideCode extends RemarkCode {
  path: string
  /** The step meant more lines than are kept. */
  more?: true
}

export interface GuideStep {
  title: string
  text: string
  /** What to look at closely; null where nothing stands out. */
  look: string | null
  /** The files to read in this step; each file is in one step. */
  files: string[]
  code: GuideCode[]
}

/**
 * The order a pull request is best read in, as an agent wrote it from the diff. Its words are plain text, with code in
 * `backticks`; its files and code are ones the pull request has at `headSha`.
 */
export interface PullRequestGuide {
  headSha: string
  steps: GuideStep[]
  /** Files the agent read and put in no step. */
  others: string[]
  /** Files the agent was not given: too large, generated, or nothing the host shows as lines. */
  notRead: string[]
}

/** Nothing can write a guide until a model is chosen. */
export const GUIDE_NO_MODEL_CODE = 'pull_request_guide_no_model'
