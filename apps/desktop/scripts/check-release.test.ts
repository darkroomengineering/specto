import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	checkDraft,
	checkPublished,
	type Draft,
	loadDraft,
	parseConfig,
	type UpdaterConfig,
} from './check-release'

const repo = 'darkroomengineering/specto'
const endpoint = `https://github.com/${repo}/releases/latest/download/latest.json`
const config: UpdaterConfig = {
	product: 'Specto',
	version: '1.2.6',
	endpoint,
	repo,
	hasPubkey: true,
	createUpdaterArtifacts: true,
}
const url = (name: string, segment = 'v1.2.6') =>
	`https://github.com/${repo}/releases/download/${segment}/${name}`
const h = (c: string) => c.repeat(64)

/** What tauri-action v0 attaches for this workflow's matrix, with signatures that agree. */
function good(): Draft {
	const assets = new Map([
		['Specto_1.2.6_aarch64.dmg', h('a')],
		['Specto_1.2.6_x64.dmg', h('b')],
		['Specto_1.2.6_x64_en-US.msi', h('c')],
		['Specto_1.2.6_x64_en-US.msi.sig', h('1')],
		['Specto_1.2.6_x64-setup.exe', h('e')],
		['Specto_1.2.6_x64-setup.exe.sig', h('2')],
		['Specto_aarch64.app.tar.gz', h('f')],
		['Specto_aarch64.app.tar.gz.sig', h('3')],
		['Specto_x64.app.tar.gz', h('9')],
		['Specto_x64.app.tar.gz.sig', h('4')],
		['latest.json', h('5')],
	])
	const sigs = new Map([
		['Specto_1.2.6_x64_en-US.msi.sig', 'SIG-MSI'],
		['Specto_1.2.6_x64-setup.exe.sig', 'SIG-NSIS'],
		['Specto_aarch64.app.tar.gz.sig', 'SIG-ARM'],
		['Specto_x64.app.tar.gz.sig', 'SIG-X64'],
	])
	return {
		tag: 'v1.2.6',
		assets,
		sigs,
		feed: {
			version: '1.2.6',
			platforms: {
				'darwin-aarch64': { url: url('Specto_aarch64.app.tar.gz'), signature: 'SIG-ARM' },
				'darwin-x86_64': { url: url('Specto_x64.app.tar.gz'), signature: 'SIG-X64' },
				'windows-x86_64': { url: url('Specto_1.2.6_x64-setup.exe'), signature: 'SIG-NSIS' },
			},
		},
	}
}

const findings = (d: Draft, c: UpdaterConfig = config) =>
	Object.fromEntries(checkDraft(d, c).map((r) => [r.id, r.findings]))
const failing = (d: Draft, c: UpdaterConfig = config) =>
	checkDraft(d, c)
		.filter((r) => r.findings.length)
		.map((r) => r.id)
const feedOf = (d: Draft) => {
	if (typeof d.feed === 'string') throw new Error('fixture has no feed')
	return d.feed
}
const drop = (d: Draft, ...names: string[]) => {
	for (const n of names) {
		d.assets.delete(n)
		d.sigs.delete(n)
	}
	return d
}

describe('a correct release', () => {
	test('passes all four checks', () => {
		expect(failing(good())).toEqual([])
	})
	test('passes when draft URLs carry a temporary segment instead of the tag', () => {
		const d = good()
		for (const e of Object.values(feedOf(d).platforms))
			e.url = url(e.url.slice(e.url.lastIndexOf('/') + 1), 'untagged-0123abcd')
		expect(failing(d)).toEqual([])
	})
})

describe('D1 latest.json', () => {
	test('missing', () => {
		const d = drop(good(), 'latest.json')
		d.feed = 'latest.json is not attached'
		expect(findings(d).D1).toEqual(['latest.json is not attached'])
	})
	test('wrong version', () => {
		const d = good()
		feedOf(d).version = '1.2.5'
		expect(findings(d).D1).toEqual(['latest.json version 1.2.5 is not 1.2.6'])
	})
	test('missing platform', () => {
		const d = good()
		delete feedOf(d).platforms['darwin-aarch64']
		expect(findings(d).D1).toEqual(['latest.json has no darwin-aarch64 entry'])
	})
	test('points at a file that is not attached', () => {
		const d = good()
		const e = feedOf(d).platforms['darwin-x86_64']
		if (e) e.url = url('Specto_universal.app.tar.gz')
		expect(findings(d).D1).toEqual([
			'darwin-x86_64 points at Specto_universal.app.tar.gz, which is not attached',
		])
	})
	test('points outside the repo', () => {
		const d = good()
		const e = feedOf(d).platforms['windows-x86_64']
		if (e) e.url = 'https://example.invalid/Specto_1.2.6_x64-setup.exe'
		expect(failing(d)).toEqual(['D1'])
	})
	test('signature differs from the .sig file', () => {
		const d = good()
		const e = feedOf(d).platforms['windows-x86_64']
		if (e) e.signature = 'OTHER'
		expect(findings(d).D1).toEqual([
			'windows-x86_64 signature does not match Specto_1.2.6_x64-setup.exe.sig',
		])
	})
})

describe('D2 signatures', () => {
	test('a bundle without a .sig', () => {
		const d = drop(good(), 'Specto_1.2.6_x64_en-US.msi.sig')
		expect(findings(d).D2).toEqual([
			'Specto_1.2.6_x64_en-US.msi has no Specto_1.2.6_x64_en-US.msi.sig',
		])
	})
	test('an empty .sig', () => {
		const d = good()
		d.sigs.set('Specto_1.2.6_x64_en-US.msi.sig', '')
		expect(findings(d).D2).toEqual(['Specto_1.2.6_x64_en-US.msi.sig is empty'])
	})
	test('no updater pubkey', () => {
		expect(failing(good(), { ...config, hasPubkey: false })).toEqual(['D2'])
	})
})

describe('D3 unversioned copies', () => {
	test('none attached is fine', () => {
		expect(findings(good()).D3).toEqual([])
	})
	test('a copy from a different build', () => {
		const d = good()
		d.assets.set('Specto_x64.dmg', h('7'))
		expect(findings(d).D3).toEqual([
			'Specto_x64.dmg (77777777) differs from Specto_1.2.6_x64.dmg (bbbbbbbb)',
		])
	})
	test('an identical copy passes', () => {
		const d = good()
		d.assets.set('Specto_x64.dmg', h('b'))
		expect(findings(d).D3).toEqual([])
	})
	test('a copy with no versioned original', () => {
		const d = drop(good(), 'Specto_1.2.6_aarch64.dmg')
		d.assets.set('Specto_aarch64.dmg', h('a'))
		expect(findings(d).D3).toEqual([
			'Specto_aarch64.dmg has no versioned original Specto_1.2.6_aarch64.dmg',
		])
	})
})

describe('D4 Mac architectures', () => {
	test('no Apple Silicon updater archive', () => {
		const d = drop(good(), 'Specto_aarch64.app.tar.gz', 'Specto_aarch64.app.tar.gz.sig')
		expect(findings(d).D4).toEqual(['Specto_aarch64.app.tar.gz is not attached'])
	})
})

test('a release shaped like the public v1.2.5 fails all four checks', () => {
	const d: Draft = {
		tag: 'v1.2.5',
		assets: new Map([
			['Specto_1.2.5_x64-setup.exe', h('2')],
			['Specto_1.2.5_x64.dmg', h('b')],
			['Specto_1.2.5_x64_en-US.msi', h('7')],
			['Specto_aarch64.dmg', h('1')],
			['Specto_x64-setup.exe', h('f')],
			['Specto_x64.app.tar.gz', h('d')],
			['Specto_x64.dmg', h('8')],
			['Specto_x64_en-US.msi', h('5')],
		]),
		sigs: new Map(),
		feed: 'latest.json is not attached',
	}
	expect(failing(d, { ...config, version: '1.2.5' })).toEqual(['D1', 'D2', 'D3', 'D4'])
})

describe('loadDraft', () => {
	test('hashes every file, reads .sig files and parses latest.json', () => {
		const dir = mkdtempSync(join(tmpdir(), 'release-'))
		writeFileSync(join(dir, 'Specto_x64.app.tar.gz'), 'archive')
		writeFileSync(join(dir, 'Specto_x64.app.tar.gz.sig'), 'SIG\n')
		writeFileSync(join(dir, 'latest.json'), JSON.stringify({ version: '1.2.6', platforms: {} }))
		const d = loadDraft(dir, 'v1.2.6')
		// printf 'archive' | shasum -a 256
		expect(d.assets.get('Specto_x64.app.tar.gz')).toBe(
			'0eb3e36bfb24dcd9bb1d1bece1531216b59539a8fde17ee80224af0653c92aa3'
		)
		expect(d.sigs.get('Specto_x64.app.tar.gz.sig')).toBe('SIG')
		expect(d.feed).toEqual({ version: '1.2.6', platforms: {} })
	})
	test('reports invalid JSON', () => {
		const dir = mkdtempSync(join(tmpdir(), 'release-'))
		writeFileSync(join(dir, 'latest.json'), '{')
		expect(loadDraft(dir, 'v1.2.6').feed).toBe('latest.json is not valid JSON')
	})
})

describe('parseConfig', () => {
	test('reads the shipped tauri.conf.json', () => {
		const path = join(import.meta.dir, '../src-tauri/tauri.conf.json')
		const conf = parseConfig(JSON.parse(readFileSync(path, 'utf8')))
		expect(conf.repo).toBe(repo)
		expect(conf.hasPubkey).toBe(true)
		expect(conf.createUpdaterArtifacts).toBe(true)
	})
	test('refuses an endpoint that is not a GitHub latest.json', () => {
		expect(() =>
			parseConfig({
				productName: 'Specto',
				version: '1',
				plugins: { updater: { endpoints: ['https://x.dev/feed'] } },
			})
		).toThrow('updater endpoint is not a GitHub latest.json URL')
	})
})

describe('checkPublished', () => {
	const feed = feedOf(good())
	const fake =
		(feedStatus: number, body: unknown, assetStatus = 206) =>
		async (target: string) =>
			target === endpoint
				? new Response(JSON.stringify(body), { status: feedStatus })
				: new Response('x', { status: assetStatus })

	test('passes when the feed serves the tag and every URL downloads', async () => {
		expect(await checkPublished(config, 'v1.2.6', fake(200, feed), 1, 0)).toEqual([])
	})
	test('fails on a 404 feed', async () => {
		expect(await checkPublished(config, 'v1.2.6', fake(404, null), 2, 0)).toEqual([
			`${endpoint} returned HTTP 404`,
		])
	})
	test('fails when the feed still serves the old version', async () => {
		expect(
			await checkPublished(config, 'v1.2.6', fake(200, { ...feed, version: '1.2.5' }), 2, 0)
		).toEqual([`${endpoint} still serves 1.2.5, not 1.2.6`])
	})
	test('fails when a platform URL does not download', async () => {
		const result = await checkPublished(config, 'v1.2.6', fake(200, feed, 404), 1, 0)
		expect(result).toHaveLength(3)
		expect(result[0]).toContain('darwin-aarch64')
	})
})
