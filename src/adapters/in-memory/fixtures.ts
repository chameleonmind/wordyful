export interface SampleFixture {
  id: string
  label: string
  description: string
  bytes: () => Uint8Array
}

const encoder = new TextEncoder()

const supported = `# A portable chapter

This editor keeps **strong text**, *emphasis*, ***nested marks***, and \`inline code\` inside a deliberately small Markdown model.

> A quotation can contain a [link](https://example.com "Example") and supported nested content.
>
> - A nested bullet

3. An ordered list starting at three

Line one  
line two after a deliberate hard break.

\`\`\`ts title="sample"
const message = "No remote assets";
\`\`\`

---

Escaped *literal punctuation* remains ordinary text.
`

const unsupported = `# This file stays read-only

Ordinary prose is present, but one unsupported construct is enough to suspend editing.

![Remote image](https://example.com/image.png)

| Name | Value |
| --- | --- |
| safety | first |

- [x] task marker

<script>alert('never')</script>
`

function largeFixture(): Uint8Array {
  const paragraph =
    'measuredword preserves portable prose while the editor records deterministic performance evidence. '
  const targetWords = 100_000
  const targetBytes = 1024 * 1024
  const wordsPerParagraph = paragraph.trim().split(/\s+/).length
  const bytesPerParagraph = encoder.encode(paragraph).byteLength
  const repetitions = Math.max(
    Math.ceil(targetWords / wordsPerParagraph),
    Math.ceil(targetBytes / bytesPerParagraph),
  )
  const sections: string[] = ['# Large document benchmark\n']
  for (let index = 0; index < repetitions; index += 1) {
    if (index % 80 === 0) sections.push(`\n## Section ${Math.floor(index / 80) + 1}\n`)
    sections.push(paragraph)
    if (index % 8 === 7) sections.push('\n\n')
  }
  return encoder.encode(sections.join(''))
}

function typewriterFixture(): Uint8Array {
  const sections = [
    '# Typewriter positioning',
    '',
    'The first visual line must be able to rest at the same quiet reading position as every line that follows it.',
  ]
  for (let index = 1; index <= 36; index += 1) {
    sections.push(
      '',
      `Paragraph ${String(index).padStart(2, '0')} keeps a deliberately long sentence in the prototype so narrower windows create several wrapped visual lines while typing, clicking, selecting, resizing, and navigating remain deterministic. The final words identify wrapped line ${String(index).padStart(2, '0')}.`,
    )
  }
  sections.push(
    '',
    'The last visual line must reach the target without inserting serialized content.',
  )
  return encoder.encode(`${sections.join('\n')}\n`)
}

export const sampleFixtures: SampleFixture[] = [
  {
    id: 'supported',
    label: 'Supported document',
    description: 'Every primary supported block and mark in a calm editing surface.',
    bytes: () => encoder.encode(supported),
  },
  {
    id: 'frontmatter',
    label: 'BOM + CRLF frontmatter',
    description: 'A byte-preserved YAML envelope around a normalized editable body.',
    bytes: () =>
      encoder.encode(
        '\ufeff---\r\n# YAML comment\r\naliases: &names [one, two]\r\ncopy: *names\r\n...\r\n# Frontmatter is isolated\r\n\r\nOnly this body enters Milkdown.\r\n',
      ),
  },
  {
    id: 'unsupported',
    label: 'Unsupported syntax',
    description: 'Images, tables, tasks, and HTML force an inert read-only view.',
    bytes: () => encoder.encode(unsupported),
  },
  {
    id: 'mixed-lines',
    label: 'Mixed line endings',
    description: 'An ambiguous envelope defaults to read-only.',
    bytes: () => encoder.encode('# CRLF first\r\n\r\nThen LF\n'),
  },
  {
    id: 'invalid-utf8',
    label: 'Invalid UTF-8',
    description: 'Unsafe bytes are diagnosed without attempting to render text.',
    bytes: () => new Uint8Array([0x54, 0x65, 0x78, 0x74, 0xc3, 0x28]),
  },
  {
    id: 'large',
    label: '100,000-word benchmark',
    description: 'Generated only when selected; exceeds the reference word-count gate.',
    bytes: largeFixture,
  },
  {
    id: 'typewriter',
    label: 'Typewriter positioning',
    description: 'Wrapped lines and document boundaries for the P‑04 scroll matrix.',
    bytes: typewriterFixture,
  },
]
