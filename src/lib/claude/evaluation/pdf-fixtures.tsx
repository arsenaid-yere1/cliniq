import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import React from 'react'
import { Document, Image as PdfImage, Page, Text, renderToBuffer } from '@react-pdf/renderer'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { createCanvas } from '@napi-rs/canvas'
import { chart, stressChart, matchesReports, type PdfKind } from './expected-facts'
import { extractMriFromPdf } from '../extract-mri'
import { extractCtScanFromPdf } from '../extract-ct-scan'
import { extractXRayFromPdf } from '../extract-x-ray'
import { extractChiroFromPdf } from '../extract-chiro'
import { extractPtFromPdf } from '../extract-pt'
import { extractPainManagementFromPdf } from '../extract-pain-management'
import { extractOrthopedicFromPdf } from '../extract-orthopedic'
import type { Fixture } from './paired-runner'

const extractors = {
  mri: extractMriFromPdf,
  'ct-scan': extractCtScanFromPdf,
  'x-ray': extractXRayFromPdf,
  chiro: extractChiroFromPdf,
  pt: extractPtFromPdf,
  'pain-management': extractPainManagementFromPdf,
  orthopedic: extractOrthopedicFromPdf,
}

function raster(lines: string[], index: number) {
  const canvas = createCanvas(1224, 1584)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, 1224, 1584)
  const variant = index - 16
  if (variant === 0) {
    ctx.translate(612, 792)
    ctx.rotate(Math.PI / 2)
    ctx.scale(0.73, 0.73)
    ctx.translate(-612, -792)
  }
  if (variant === 1) ctx.filter = 'blur(1.45px)'
  if (variant === 2) ctx.transform(1, 0.035, -0.015, 1, 20, 0)
  ctx.fillStyle = variant === 1 ? '#999' : 'black'
  ctx.font = '24px sans-serif'
  lines.forEach((line, i) => {
    if (ctx.measureText(line).width > 1120) throw Error('Clipped scan')
    ctx.fillText(line, 50, 70 + i * 36)
  })
  if (variant === 2 || variant === 3) {
    ctx.filter = 'none'
    ctx.translate(470, 128)
    ctx.rotate(-0.13)
    ctx.strokeStyle = 'rgba(151,34,42,.45)'
    ctx.lineWidth = 4
    ctx.strokeRect(0, -40, 300, 58)
    ctx.fillStyle = 'rgba(151,34,42,.55)'
    ctx.font = 'bold 34px sans-serif'
    ctx.fillText('COPY RECEIVED', 12, 2)
    ctx.fillStyle = '#234080'
    ctx.font = 'italic 30px cursive'
    ctx.fillText('recheck side', -190, 86)
    ctx.beginPath()
    ctx.moveTo(-215, 80)
    ctx.lineTo(-240, 90)
    ctx.lineTo(-264, 65)
    ctx.strokeStyle = '#234080'
    ctx.stroke()
  }
  return canvas.toBuffer('image/png')
}

export async function pdfFixtures(referenceDir?: string) {
  // React PDF may serialize the same objects in different orders. Reuse
  // the approved bytes, checking the full corpus digest before invocation.
  if (!referenceDir && (process.env.MODEL_EVAL_MODE === 'smoke' || process.env.MODEL_EVAL_MODE === 'full'))
    throw Error('MODEL_EVAL_REFERENCE_DIR must point to the reviewed synthetic preview')
  const fixtures: Fixture[] = []
  for (const kind of Object.keys(extractors) as PdfKind[]) {
    for (let index = 0; index < 20; index++) {
      const { pages, facts, regions } = index < 12 ? chart(kind, index) : stressChart(kind, index)
      const scan = (index >= 6 && index < 12) || index >= 16
      const id = kind + '-' + index
      const buffer = referenceDir
        ? readFileSync(join(referenceDir, id + '.pdf'))
        : await renderToBuffer(
            <Document creationDate={new Date(0)} modificationDate={new Date(0)}>
              {pages.map((lines, i) => (
                <Page key={i} size="LETTER" wrap={false}>
                  {scan ? (
                    <PdfImage src={raster(lines, index)} style={{ width: 612, height: 792 }} />
                  ) : (
                    <Text
                      style={{
                        margin: 24,
                        fontFamily: index >= 12 ? (index % 2 ? 'Courier' : 'Times-Roman') : 'Helvetica',
                        fontSize: 11,
                        lineHeight: 1.4,
                      }}
                    >
                      {lines.join('\n')}
                    </Text>
                  )}
                </Page>
              ))}
            </Document>,
          )
      const pdf = await getDocument({ data: new Uint8Array(buffer), useSystemFonts: true }).promise
      try {
        if (pdf.numPages !== pages.length) throw Error('Unexpected PDF pagination')
        for (let i = 0; i < pages.length; i++) {
          const content = await (await pdf.getPage(i + 1)).getTextContent()
          const text = content.items
            .map((t) => ('str' in t ? t.str : ''))
            .join('')
            .replace(/\s/g, '')
          if (scan ? !!text : !pages[i].every((line) => text.includes(line.replace(/\s/g, ''))))
            throw Error('Unexpected PDF text layer')
        }
      } finally {
        await pdf.destroy()
      }
      const source = buffer.toString('base64')
      fixtures.push({
        id,
        category: kind,
        subgroup: scan ? 'scan' : 'text',
        source,
        facts,
        tool: 'extract_' + kind.replaceAll('-', '_') + '_data',
        invoke: () => extractors[kind](source),
        check: (data) => matchesReports(data, regions),
      })
    }
  }
  return fixtures
}
