import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const release = `https://github.com/lijiaqi-AI-Product-Manager/unremember/releases/download/v${pkg.version}`

for (const guide of ['README.md', 'README.zh-CN.md']) {
  test(`${guide} can install the tagged archive before registry propagation`, () => {
    const doc = readFileSync(guide, 'utf8').replaceAll('\r\n', '\n')
    const instruction = `npm install --global --ignore-scripts ${release}/${pkg.name}-${pkg.version}.tgz`
    expect(doc.split('\n').find(line => line.startsWith('npm install '))).toBe(instruction)
    expect(doc).toContain(`${instruction}\nunremember --version\nunremember doctor`)
  })
}
