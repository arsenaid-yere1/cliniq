import 'server-only'
import { haiku, sonnet } from './pricing'

// These routes have no fallback. Persist the same model used for each PDF request.
export function pdfExtractionModel() {
  return process.env.PDF_EXTRACTION_HAIKU_55_ENABLED === 'true' ? haiku : sonnet
}

export function followUpIntakeModel() {
  return process.env.FOLLOW_UP_INTAKE_HAIKU_55_ENABLED === 'true' ? haiku : sonnet
}
