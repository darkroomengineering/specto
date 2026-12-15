#!/usr/bin/env bun
/**
 * Release acceptance checks for the in-app updater.
 *
 *   bun apps/desktop/scripts/check-release.ts draft <dir> <tag>   files downloaded from the draft release
 *   bun apps/desktop/scripts/check-release.ts published <tag>     the public feed, after publishing
 *
 * Exits 1 when a check fails. The four checks match the defects found on v1.2.5:
 *   D1 latest.json is attached, has this version, and each platform points at an attached, signed asset
 *   D2 every updater bundle has a non-empty .sig
 *   D3 an unversioned copy of a file is byte-identical to its versioned file
 *   D4 there is an updater archive for every Mac architecture
 */

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface UpdaterConfig {
	product: string
	version: string
	endpoint: string
	repo: string
	hasPubkey: boolean
	createUpdaterArtifacts: boolean
}

export interface FeedEntry {
	url: string
	signature: string
}

export interface Feed {
	version: string
	platforms: Record<string, FeedEntry>
}

export interface Draft {
	tag: string
	/** File name to SHA-256 hex, for every downloaded asset. */
	assets: Map<string, string>
	/** Contents of each .sig file, keyed by its file name. */
	sigs: Map<string, string>
	/** Parsed latest.json, or a reason it could not be read. */
	feed: Feed | string
}

export interface Result {
	id: 'D1' | 'D2' | 'D3' | 'D4'
	title: string
	findings: string[]
}

export const MAC_ARCHS = ['aarch64', 'x64']
export const REQUIRED_PLATFORMS = ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64']
const ENDPOINT = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/latest\/download\/latest\.json$/

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v)

export function parseConfig(conf: unknown): UpdaterConfig {
	if (!isRecord(conf)) throw new Error('tauri.conf.json is not an object')
	const updater =
		isRecord(conf.plugins) && isRecord(conf.plugins.updater) ? conf.plugins.updater : {}
	const endpoints = Array.isArray(updater.endpoints) ? updater.endpoints : []
	const endpoint = typeof endpoints[0] === 'string' ? endpoints[0] : ''
	const repo = ENDPOINT.exec(endpoint)?.[1]
	if (!repo)
		throw new Error(`updater endpoint is not a GitHub latest.json URL: ${endpoint || 'none'}`)
	if (typeof conf.productName !== 'string' || typeof conf.version !== 'string')
		throw new Error('tauri.conf.json has no productName or version')
	return {
		product: conf.productName,
		version: conf.version,
		endpoint,
		repo,
		hasPubkey: typeof updater.pubkey === 'string' && updater.pubkey.length > 0,
		createUpdaterArtifacts: isRecord(conf.bundle) && conf.bundle.createUpdaterArtifacts === true,
	}
}

/** Parses latest.json, or returns why it is not a usable feed. */
export function parseFeed(body: unknown): Feed | string {
	if (!isRecord(body)) return 'latest.json is not a JSON object'
	if (typeof body.version !== 'string') return 'latest.json has no version'
	if (!isRecord(body.platforms)) return 'latest.json has no platforms'
	const platforms: Record<string, FeedEntry> = {}
	for (const [key, entry] of Object.entries(body.platforms)) {
		if (isRecord(entry) && typeof entry.url === 'string' && typeof entry.signature === 'string')
			platforms[key] = { url: entry.url, signature: entry.signature }
	}
	return { version: body.version, platforms }
}

const versionOf = (tag: string) => tag.replace(/^v/, '')

export function checkFeed(draft: Draft, config: UpdaterConfig): Result {
	const findings: string[] = []
	const feed = draft.feed
	if (typeof feed === 'string') findings.push(feed)
	else {
		if (feed.version !== versionOf(draft.tag))
			findings.push(`latest.json version ${feed.version} is not ${versionOf(draft.tag)}`)
		const prefix = `https://github.com/${config.repo}/releases/download/`
		for (const key of REQUIRED_PLATFORMS) {
			const entry = feed.platforms[key]
			if (!entry) {
				findings.push(`latest.json has no ${key} entry`)
				continue
			}
			// A draft's URLs can carry a temporary path segment instead of the tag, so match on the file name;
			// the published check downloads each URL.
			const asset = entry.url.startsWith(prefix)
				? decodeURIComponent(entry.url.slice(entry.url.lastIndexOf('/') + 1))
				: undefined
			if (!asset) findings.push(`${key} points outside ${config.repo} releases: ${entry.url}`)
			else if (!draft.assets.has(asset))
				findings.push(`${key} points at ${asset}, which is not attached`)
			else if (!entry.signature.trim() || entry.signature.trim() !== draft.sigs.get(`${asset}.sig`))
				findings.push(`${key} signature does not match ${asset}.sig`)
		}
	}
	return { id: 'D1', title: 'latest.json is attached and consistent', findings }
}

/** Updater bundles: every .app.tar.gz, and the versioned Windows installers. */
export function updaterBundles(draft: Draft): string[] {
	const v = versionOf(draft.tag)
	return [...draft.assets.keys()].filter(
		(n) =>
			n.endsWith('.app.tar.gz') ||
			(n.includes(`_${v}_`) && (n.endsWith('-setup.exe') || n.endsWith('.msi')))
	)
}

export function checkSignatures(draft: Draft, config: UpdaterConfig): Result {
	const findings: string[] = []
	if (!config.hasPubkey) findings.push('tauri.conf.json has no updater pubkey')
	if (!config.createUpdaterArtifacts)
		findings.push('tauri.conf.json does not set bundle.createUpdaterArtifacts')
	const bundles = updaterBundles(draft)
	if (bundles.length === 0) findings.push('no updater bundles attached')
	for (const b of bundles) {
		const sig = draft.sigs.get(`${b}.sig`)
		if (sig === undefined) findings.push(`${b} has no ${b}.sig`)
		else if (!sig) findings.push(`${b}.sig is empty`)
	}
	return { id: 'D2', title: 'every updater bundle is signed', findings }
}

export function checkCopies(draft: Draft, config: UpdaterConfig): Result {
	const findings: string[] = []
	const v = versionOf(draft.tag)
	const prefix = `${config.product}_`
	for (const [name, hash] of draft.assets) {
		if (name.endsWith('.sig') || name.endsWith('.app.tar.gz') || name === 'latest.json') continue
		if (!name.startsWith(prefix) || name.includes(`_${v}_`)) continue
		const original = name.replace(prefix, `${prefix}${v}_`)
		const originalHash = draft.assets.get(original)
		if (originalHash === undefined) findings.push(`${name} has no versioned original ${original}`)
		else if (originalHash !== hash)
			findings.push(
				`${name} (${hash.slice(0, 8)}) differs from ${original} (${originalHash.slice(0, 8)})`
			)
	}
	return { id: 'D3', title: 'unversioned copies match their versioned files', findings }
}

export function checkArchs(draft: Draft, config: UpdaterConfig): Result {
	const findings = MAC_ARCHS.map((arch) => `${config.product}_${arch}.app.tar.gz`)
		.filter((n) => !draft.assets.has(n))
		.map((n) => `${n} is not attached`)
	return { id: 'D4', title: 'every Mac architecture has an updater archive', findings }
}

export function checkDraft(draft: Draft, config: UpdaterConfig): Result[] {
	return [
		checkFeed(draft, config),
		checkSignatures(draft, config),
		checkCopies(draft, config),
		checkArchs(draft, config),
	]
}

export function loadDraft(dir: string, tag: string): Draft {
	const assets = new Map<string, string>()
	const sigs = new Map<string, string>()
	for (const name of readdirSync(dir)) {
		const bytes = readFileSync(join(dir, name))
		assets.set(name, createHash('sha256').update(bytes).digest('hex'))
		if (name.endsWith('.sig')) sigs.set(name, bytes.toString('utf8').trim())
	}
	let feed: Feed | string = 'latest.json is not attached'
	if (assets.has('latest.json')) {
		try {
			feed = parseFeed(JSON.parse(readFileSync(join(dir, 'latest.json'), 'utf8')))
		} catch {
			feed = 'latest.json is not valid JSON'
		}
	}
	return { tag, assets, sigs, feed }
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>

/** After publishing: the app's endpoint serves this version, and every platform URL downloads. */
export async function checkPublished(
	config: UpdaterConfig,
	tag: string,
	fetcher: Fetch = fetch,
	attempts = 5,
	delayMs = 3000
): Promise<string[]> {
	let feed: Feed | string = 'not fetched'
	for (let i = 0; i < attempts; i++) {
		const res = await fetcher(config.endpoint, { redirect: 'follow' })
		feed = res.ok
			? parseFeed(await res.json().catch(() => null))
			: `${config.endpoint} returned HTTP ${res.status}`
		if (typeof feed !== 'string' && feed.version === versionOf(tag)) break
		if (i < attempts - 1) await Bun.sleep(delayMs)
	}
	if (typeof feed === 'string') return [feed]
	if (feed.version !== versionOf(tag))
		return [`${config.endpoint} still serves ${feed.version}, not ${versionOf(tag)}`]
	const findings: string[] = []
	for (const key of REQUIRED_PLATFORMS) {
		const entry = feed.platforms[key]
		if (!entry) {
			findings.push(`latest.json has no ${key} entry`)
			continue
		}
		const res = await fetcher(entry.url, { redirect: 'follow', headers: { Range: 'bytes=0-0' } })
		await res.body?.cancel()
		if (res.status !== 200 && res.status !== 206)
			findings.push(`${key} ${entry.url} returned HTTP ${res.status}`)
	}
	return findings
}

function fail(findings: string[]): never {
	const annotate = process.env.GITHUB_ACTIONS === 'true'
	for (const f of findings) console.error(annotate ? `::error::${f}` : `  ✗ ${f}`)
	process.exit(1)
}

async function main() {
	const [mode, ...args] = process.argv.slice(2)
	const confPath = join(import.meta.dir, '../src-tauri/tauri.conf.json')
	const config = parseConfig(JSON.parse(readFileSync(confPath, 'utf8')))
	if (mode === 'draft' && args[0] && args[1]) {
		const results = checkDraft(loadDraft(args[0], args[1]), config)
		for (const r of results) console.log(`${r.findings.length ? '✗' : '✓'} ${r.id} ${r.title}`)
		const findings = results.flatMap((r) => r.findings.map((f) => `${r.id}: ${f}`))
		if (findings.length) fail(findings)
	} else if (mode === 'published' && args[0]) {
		const findings = await checkPublished(config, args[0])
		if (findings.length) fail(findings)
		console.log(`✓ ${config.endpoint} serves ${args[0]} and every platform URL downloads`)
	} else {
		console.error('usage: check-release.ts draft <dir> <tag> | published <tag>')
		process.exit(2)
	}
}

if (import.meta.main) await main()
