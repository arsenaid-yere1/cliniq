import React from 'react'
import { renderToBuffer } from '@react-pdf/renderer'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { expect, it } from 'vitest'
import { ProcedureNotePdf, type ProcedureNotePdfData } from '../procedure-note-template'

it('renders documented NSAID status below the symptom narrative with paragraph spacing', async () => {
  const symptoms = 'Lumbar pain is rated 5/10.'
  const safety = 'The patient reports holding NSAIDs.'
  async function lineDistance(separator: string) {
    const data = {
      patientName: 'Test Patient', dob: '', dateOfVisit: '', dateOfInjury: '',
      procedureName: 'PRP', procedureNumber: 1, injectionSite: 'Lumbar', laterality: '',
      subjective: symptoms + separator + safety,
    } as ProcedureNotePdfData
    const buffer = await renderToBuffer(<ProcedureNotePdf data={data} />)
    const pdf = await getDocument({ data: new Uint8Array(buffer) }).promise
    try {
      const { items } = await (await pdf.getPage(1)).getTextContent()
      function y(text: string) {
        const item = items.find(item => 'str' in item && item.str === text)
        if (!item || !('transform' in item)) throw new Error('Missing PDF text: ' + text)
        return item.transform[5]
      }
      return y(symptoms) - y(safety)
    } finally {
      await pdf.destroy()
    }
  }
  expect(await lineDistance('\n\n')).toBeGreaterThan(await lineDistance('\n'))
})
