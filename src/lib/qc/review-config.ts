import 'server-only'
/** Enable only after the database, model evaluation, and manual rollout gates pass. */
export function qualityReviewV3Enabled() {
  return process.env.QUALITY_REVIEW_V3_ENABLED === 'true'
}

export function qualityReviewModel() {
  return process.env.QUALITY_REVIEW_OPUS_55_ENABLED === 'true' ? 'claude-opus-5-5' : 'claude-opus-4-7'
}

export function isReviewServingModel(value: unknown) {
  return value === 'claude-opus-4-7' || value === 'claude-opus-5-5' || value === 'claude-sonnet-4-6'
}
