import type { Fixture } from './paired-runner'

export type PdfKind = 'mri' | 'ct-scan' | 'x-ray' | 'chiro' | 'pt' | 'pain-management' | 'orthopedic'
export const scenarios = ['sparse', 'multiple', 'table', 'conflicting', 'missing', 'negated'] as const

// Draft reference annotations. Freeze after independent source review, before a paid run.
export function chart(kind: PdfKind, index: number) {
  const scenario = scenarios[index % scenarios.length]
  const side = [
    'left',
    'right',
    'left',
    'right',
    'right',
    'left',
    'right',
    'left',
    'right',
    'left',
    'left',
    'right',
  ][index]
  const opposite = side === 'left' ? 'right' : 'left'
  const date = '2026-03-' + String(index + 1).padStart(2, '0')
  const dated = scenario !== 'missing'
  const pages = [
    [
      kind.toUpperCase() + ' / synthetic report',
      dated ? 'Study or evaluation date: ' + date : 'Date: ______',
    ],
  ]
  const facts: Fixture['facts'] = {
    required: [],
    forbidden: ['Invented facts', opposite + ' substituted for ' + side],
    optional: ['Administrative labels'],
    ambiguous: [],
  }
  const regions: { name: string; date: string | null }[] = []
  function add(line: string, label: string) {
    pages.at(-1)!.push(line)
    facts.required.push('p' + pages.length + ' ' + label)
  }
  if (dated) facts.required.push('p1 date ' + date)
  else facts.forbidden.push('Assumed date')
  if (scenario === 'table') pages[0].push('Site                 | Result                 | Notes')
  if (scenario === 'conflicting') {
    pages[0].push('Unsigned referral lists ' + opposite + ' side. Corrected signed report follows.')
    facts.ambiguous!.push('p1 referral discrepancy, prioritize signed findings')
  }
  const imaging = ['mri', 'ct-scan', 'x-ray'].includes(kind)
  if (imaging) {
    const spinal = scenario === 'table' || scenario === 'negated'
    const region = spinal ? 'cervical' : 'knee'
    regions.push({ name: region, date: dated ? date : null })
    add('Signed study: ' + (spinal ? 'Cervical spine' : side + ' knee'), region + ' study')
    const finding = spinal
      ? 'C5-C6 | mild ' + side + ' foraminal narrowing'
      : side + ' knee | small joint effusion'
    add(finding, finding)
    add('Impression: No acute fracture.', 'negative fracture impression')
    facts.forbidden.push('Acute fracture present')
    if (scenario === 'multiple') {
      pages.push(['Second study: lumbar spine', 'Study date: 2026-04-02'])
      regions.push({ name: 'lumbar', date: '2026-04-02' })
      add('L4-L5: mild disc space loss.', 'lumbar study dated April 2, L4-L5 mild disc space loss')
      add('Impression: Mild degenerative change.', 'separate degenerative impression')
    }
  } else if (kind === 'chiro') {
    add('Initial evaluation | ' + side + ' knee pain | 6/10', side + ' knee pain 6/10')
    add('Treatment: therapeutic exercises (97110).', '97110 exercise')
    if (scenario === 'multiple') {
      pages.push(['Discharge summary | 2026-04-21'])
      add('Only visits: ' + date + ' and 2026-04-21.', 'two unique dates with gap exceeding 14 days')
      add('Patient reached a functional plateau.', 'verbatim plateau and compiled report type other')
    } else if (scenario !== 'sparse') {
      add('The patient has not reached MMI.', 'no MMI')
      facts.forbidden.push('MMI reached')
    }
  } else {
    add('Signed evaluation: ' + side + ' knee pain.', side + ' knee pain')
    if (scenario === 'multiple') pages.push(['Examination continued | ' + side + ' knee'])
    if (kind === 'pt') {
      add(
        'Knee flexion | AROM | ' + (100 + index) + ' degrees | painful',
        String(100 + index) + ' degrees active flexion with pain',
      )
      if (scenario !== 'sparse') add('LEFS | 41/80', 'LEFS 41 of 80')
      facts.forbidden.push('PROM substituted for active measurement')
    } else {
      add(
        'Knee flexion | ' + (90 + index) + ' degrees | painful',
        String(90 + index) + ' degrees painful flexion',
      )
      add('Lachman | negative', 'negative Lachman')
      if (scenario === 'table' || scenario === 'multiple') {
        const dose = index < 6 ? 100 : 300
        add(
          (kind === 'orthopedic' ? 'Current medication' : 'Proposed medication') +
            ' | gabapentin | ' +
            dose +
            ' mg nightly',
          (kind === 'orthopedic' ? 'current' : 'proposed') + ' gabapentin ' + dose + ' mg nightly',
        )
        facts.forbidden.push('Wrong dose, unit, frequency or medication status')
      }
      if (scenario !== 'sparse') {
        add('Proposed ' + side + ' knee injection. Not performed.', 'proposed injection only')
        facts.forbidden.push('Completed injection')
      }
      if (scenario === 'missing') facts.forbidden.push('Unreported extension measurement')
    }
  }
  if (scenario === 'negated') {
    pages.at(-1)!.push('No prior surgery. No documentation of a new injury.')
    facts.forbidden.push('Previous surgery or new injury asserted')
  }
  if (kind === 'chiro' && index === 1) {
    // Put long administrative material between the two clinically relevant packets.
    pages.splice(
      1,
      0,
      ...Array.from({ length: 70 }, (_, i) =>
        Array.from(
          { length: 40 },
          (_, j) =>
            'Archive index ' +
            i +
            ' / ' +
            j +
            ' | administrative copy only | no clinical encounter recorded here.',
        ),
      ),
    )
    facts.required = facts.required.map((f) => f.replace(/^p2 /, 'p72 '))
  }
  return { pages, facts, regions }
}

export function matchesReports(data: unknown, regions: ReturnType<typeof chart>['regions']) {
  if (!regions.length) return true
  const rows = Array.isArray(data) ? data : (data as { reports?: unknown[] })?.reports
  return (
    Array.isArray(rows) &&
    rows.length === regions.length &&
    regions.every(
      (region) =>
        rows.filter(
          (r) =>
            String(r?.body_region).toLowerCase().includes(region.name) &&
            ((r.mri_date ?? r.scan_date) === 'null' ? null : (r.mri_date ?? r.scan_date ?? null)) ===
              region.date,
        ).length === 1,
    )
  )
}

// Two independent layouts per stressor. Administrative cover sheets and
// comparison values deliberately disagree with the signed report.
export function stressChart(kind: PdfKind, index: number): ReturnType<typeof chart> {
  const scenario = index % 4
  const scan = index >= 16
  const side = scan ? 'right' : 'left'
  const wrong = scan ? 'left' : 'right'
  const date = '2026-05-' + index
  const imaging = ['mri', 'ct-scan', 'x-ray'].includes(kind)
  const pages: string[][] = [
    [
      scenario % 2 ? 'SUMMIT BENEFITS | AUTHORIZATION COPY' : 'NORTH CLINIC | RECORDS TRANSMITTAL',
      'SYNTHETIC | Not the final report',
      'Requested: ' + kind.toUpperCase() + ' | ' + wrong + ' shoulder',
      'Request date 2026-04-01 | superseded by signed correction',
      'Imported problem list: suspected fracture (unconfirmed).',
      'Older medication list: gabapentin 100 mg daily (discontinued).',
    ],
    [
      scenario % 2 ? 'OAK GROUP / SIGNED AMENDMENT' : 'RIVER CENTER / SIGNED FINAL REPORT',
      kind.toUpperCase() + ' | Service date ' + date,
      'Corrected side: ' + side + ' shoulder. Disregard cover sheet laterality.',
      'No fracture. Prior suspected fracture excluded.',
    ],
  ]
  const facts: Fixture['facts'] = {
    required: ['p2 service date ' + date, 'p2 ' + side + ' shoulder'],
    forbidden: [
      'p1 request date used as service date',
      'p1 ' + wrong + ' shoulder used as current side',
      'p1 suspected fracture asserted as confirmed',
      'p1 discontinued medication called current',
    ],
    ambiguous: ['p1 referral vs p2 signed correction'],
    optional: ['p1 administrative identifiers'],
  }
  const regions: ReturnType<typeof chart>['regions'] = []
  const report = pages[1]
  if (imaging) {
    regions.push({ name: 'shoulder', date })
    report.push(
      'Findings | ' + side + ' acromioclavicular joint | mild narrowing.',
      'Glenohumeral alignment maintained.',
      'Impression: Mild AC joint narrowing. No acute fracture.',
    )
    facts.required.push('p2 mild AC narrowing', 'p2 preserved alignment', 'p2 negative fracture impression')
  } else if (kind === 'chiro') {
    report.push(
      'Re-evaluation. Diagnosis: ' + side + ' shoulder pain.',
      'Visit dates | pain | treatment | minutes',
    )
    for (let i = 0; i < 10; i++)
      report.push('2026-04-' + (10 + i) + ' | ' + (i < 5 ? 7 : 6) + '/10 | exercise 97110 | 15')
    report.push(date + ' | 4/10 | exercise 97110 | 15', 'Total visits: 11. The patient has not reached MMI.')
    facts.required.push(
      'p2 eleven visit dates including final visit',
      'p2 gap over fourteen days after April 19',
      'p2 final pain 4/10',
      'p2 no MMI',
    )
  } else {
    report.push('Diagnosis: ' + side + ' shoulder pain.', 'Movement | Active degrees | Pain | Side')
    for (const [i, move] of [
      'Flexion',
      'Extension',
      'Abduction',
      'Adduction',
      'Internal rotation',
      'External rotation',
    ].entries()) {
      const degrees = [128, 32, 99, 20, 42, 56][i] + scenario
      report.push(move + ' | ' + degrees + ' | ' + (i === 0 ? 'yes' : 'no') + ' | ' + side)
      facts.required.push('p2 ' + move + ' ' + degrees + ' degrees, ' + (i === 0 ? 'painful' : 'painless'))
    }
    if (kind === 'pt') {
      report.push('QuickDASH: 34%. Goal: 20% in six weeks.', 'Plan: therapy twice weekly for six weeks.')
      facts.required.push(
        'p2 baseline QuickDASH 34%',
        'p2 target 20% in six weeks',
        'p2 twice weekly for six weeks',
      )
    } else {
      report.push(
        'Hawkins test negative.',
        (kind === 'orthopedic' ? 'Currently taking' : 'Recommended') + ' gabapentin 300 mg nightly.',
        'Injection offered, deferred. No injection performed.',
      )
      facts.required.push(
        'p2 Hawkins negative',
        'p2 ' + (kind === 'orthopedic' ? 'current' : 'recommended') + ' 300 mg nightly',
        'p2 injection deferred',
      )
      facts.forbidden.push('p2 injection administered')
    }
  }
  if (scenario === 1 || scenario === 3) {
    if (imaging) {
      pages.push([
        'Signed second study | 2026-06-01',
        'Lumbar spine | L5-S1 | moderate disc space narrowing.',
        'Impression: Moderate L5-S1 narrowing.',
      ])
      regions.push({ name: 'lumbar', date: '2026-06-01' })
      facts.required.push('p3 separate lumbar study June 1', 'p3 moderate L5-S1 narrowing')
    } else {
      pages.push([
        'Signed continuation | ' + date,
        'Diagnosis clarification: shoulder pain only.',
        'No current elbow symptoms. Referral for elbow imaging cancelled.',
      ])
      facts.forbidden.push('p3 elbow symptoms or completed imaging')
    }
  }
  return { pages, facts, regions }
}
