#!/usr/bin/env node
// Generate procedural 3D models (glTF 2.0 binary, .glb) for templates whose shape we know, and point
// the templates at them (model_3d + model_3d_info.method: generated).
//
//   npm run models                     # every template the generator knows
//   npm run models -- racks/conteg     # only paths under a prefix
//   npm run models -- --check          # exit 1 when a model or YAML file is out of date
//
// The output is deterministic: re-running the same generator writes byte-identical files, so a run
// without generator changes is a no-op. Generated models are our own work and CC0, like the data.
//
// Conventions (docs/3d-models.md): metres; origin at the front-bottom-left corner; +Y up; +Z towards
// the rear, so the front face is at z = 0 and the rear at z = depth; the body spans x ∈ [0, width].
// Standing in front of a unit and looking at its front face, x = 0 is on your RIGHT. Each model is
// built at the template's exact outer dimensions; the viewer scales it to the asset's box.
//
// Fine detail (perforation, coil fins, wire grilles, vent slots) comes from tiny repeating textures
// rasterised here and encoded with sharp, which keeps every file far below the size budget.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import YAML from 'yaml';
import { KEY_ORDER, KINDS, ROOT, listTemplates } from './lib/repo.mjs';

const GENERATOR = 'Atlas device library generator (scripts/generate-models.mjs)';
const MODEL_FILE = 'model.glb';

// ---------------------------------------------------------------- vectors

const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => mul(a, 1 / (Math.hypot(a[0], a[1], a[2]) || 1));
const X = [1, 0, 0];
const Y = [0, 1, 0];
const Z = [0, 0, 1];
const NX = [-1, 0, 0];
const NY = [0, -1, 0];
const NZ = [0, 0, -1];

// ---------------------------------------------------------------- materials

const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
/** glTF colour factors are linear; templates and designers speak sRGB hex. */
const linearRgb = (hex) => {
	const n = parseInt(hex.slice(1), 16);
	return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(toLinear(v / 255) * 1e4) / 1e4);
};
const luminance = (hex) => {
	const [r, g, b] = linearRgb(hex);
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/**
 * A PBR metal/roughness material. Options: texture (key of TEXTURES), tile ([u, v] metres per texture
 * repeat; without it a face maps the texture once), alpha ('BLEND' | 'MASK'), opacity, doubleSided,
 * emissive (sRGB hex).
 */
const material = (name, color, opts = {}) => ({ name, color, metallic: 0.3, roughness: 0.55, ...opts });

// ---------------------------------------------------------------- geometry

/** A named glTF node: one mesh with one primitive per material. Positions are given in model space. */
class Node {
	constructor(name, pivot = null) {
		this.name = name;
		// Doors get their hinge as the node origin so a viewer can swing them open.
		this.pivot = pivot;
		this.parts = new Map();
	}

	part(m) {
		let p = this.parts.get(m.name);
		if (!p) this.parts.set(m.name, (p = { mat: m, pos: [], nrm: [], uv: [], idx: [] }));
		else if (p.mat !== m) throw new Error(`two materials named ${m.name}`);
		return p;
	}

	/** Planar convex polygon. Winding follows the given normal(s), so callers never think about it. */
	face(m, pts, normal, uvs) {
		const p = this.part(m);
		const normals = Array.isArray(normal[0]) ? normal : pts.map(() => normal);
		const want = normals.reduce(add, [0, 0, 0]);
		const newell = [0, 0, 0];
		for (let i = 0; i < pts.length; i++) {
			const a = pts[i];
			const b = pts[(i + 1) % pts.length];
			newell[0] += (a[1] - b[1]) * (a[2] + b[2]);
			newell[1] += (a[2] - b[2]) * (a[0] + b[0]);
			newell[2] += (a[0] - b[0]) * (a[1] + b[1]);
		}
		const order = pts.map((_, i) => i);
		if (dot(newell, want) < 0) order.reverse();
		const base = p.pos.length / 3;
		for (const i of order) {
			p.pos.push(...pts[i]);
			p.nrm.push(...norm(normals[i]));
			p.uv.push(...(uvs?.[i] ?? [0, 0]));
		}
		for (let i = 1; i < pts.length - 1; i++) p.idx.push(base, base + i, base + i + 1);
	}

	/** Rectangle from its top-left corner p (as seen from outside), image-right u and image-down v. */
	quad(m, p, u, v, w, h, uvRect) {
		if (w <= 0 || h <= 0) return;
		const tr = add(p, mul(u, w));
		const br = add(tr, mul(v, h));
		const bl = add(p, mul(v, h));
		const [u0, v0, u1, v1] = uvRect ?? (m.tile ? [0, 0, w / m.tile[0], h / m.tile[1]] : [0, 0, 1, 1]);
		this.face(m, [p, tr, br, bl], cross(v, u), [[u0, v0], [u1, v0], [u1, v1], [u0, v1]]);
	}

	/**
	 * Axis-aligned rectangle facing `dir` ('-z' front, '+z' rear, '+x' / '-x' sides, '+y' up, '-y' down),
	 * spanning a0..a1 × b0..b1 in the two other axes (x/y, z/y or x/z) at coordinate c. Textures read
	 * upright and left-to-right as seen by someone looking at that face.
	 */
	rect(m, dir, a0, b0, a1, b1, c, uvRect) {
		const w = a1 - a0;
		const h = b1 - b0;
		switch (dir) {
			case '-z': return this.quad(m, [a1, b1, c], NX, NY, w, h, uvRect);
			case '+z': return this.quad(m, [a0, b1, c], X, NY, w, h, uvRect);
			case '+x': return this.quad(m, [c, b1, a1], NZ, NY, w, h, uvRect); // a = z, b = y
			case '-x': return this.quad(m, [c, b1, a0], Z, NY, w, h, uvRect);
			case '+y': return this.quad(m, [a1, c, b1], NX, NZ, w, h, uvRect); // a = x, b = z
			case '-y': return this.quad(m, [a1, c, b0], NX, Z, w, h, uvRect);
			default: throw new Error(dir);
		}
	}

	/** Axis-aligned box; `skip` leaves faces out (e.g. where another surface replaces them). */
	box(m, [x0, y0, z0], [x1, y1, z1], { skip = [], faces = {} } = {}) {
		const f = (dir, ...args) => !skip.includes(dir) && this.rect(faces[dir] ?? m, dir, ...args);
		f('-z', x0, y0, x1, y1, z0);
		f('+z', x0, y0, x1, y1, z1);
		f('+x', z0, y0, z1, y1, x1);
		f('-x', z0, y0, z1, y1, x0);
		f('+y', x0, z0, x1, z1, y1);
		f('-y', x0, z0, x1, z1, y0);
	}

	/** Oriented box: centre, three orthonormal axes and half extents. */
	obox(m, c, axes, half) {
		for (let k = 0; k < 3; k++) {
			const [i, j] = [0, 1, 2].filter((n) => n !== k);
			for (const s of [-1, 1]) {
				const centre = add(c, mul(axes[k], s * half[k]));
				const ai = mul(axes[i], half[i]);
				const aj = mul(axes[j], half[j]);
				const pts = [sub(sub(centre, ai), aj), sub(add(centre, ai), aj), add(add(centre, ai), aj), add(sub(centre, ai), aj)];
				this.face(m, pts, mul(axes[k], s));
			}
		}
	}

	/** Cylinder along unit axis n through centre c. `inside` turns the normals inwards (a bore). */
	cylinder(m, c, n, r, len, { segs = 24, caps = true, inside = false } = {}) {
		const a = norm(cross(n, Math.abs(n[1]) < 0.9 ? Y : X));
		const b = cross(n, a);
		const half = mul(n, len / 2);
		const dir = (i) => add(mul(a, Math.cos((i / segs) * 2 * Math.PI)), mul(b, Math.sin((i / segs) * 2 * Math.PI)));
		const at = (d, s) => add(add(c, mul(half, s)), mul(d, r));
		for (let i = 0; i < segs; i++) {
			const d0 = dir(i);
			const d1 = dir(i + 1);
			const n0 = inside ? mul(d0, -1) : d0;
			const n1 = inside ? mul(d1, -1) : d1;
			this.face(m, [at(d0, -1), at(d1, -1), at(d1, 1), at(d0, 1)], [n0, n1, n1, n0], [[i / segs, 1], [(i + 1) / segs, 1], [(i + 1) / segs, 0], [i / segs, 0]]);
		}
		if (caps) {
			const ring = (s) => Array.from({ length: segs }, (_, i) => at(dir(i), s));
			const uvs = Array.from({ length: segs }, (_, i) => [0.5 + 0.5 * Math.cos((i / segs) * 2 * Math.PI), 0.5 - 0.5 * Math.sin((i / segs) * 2 * Math.PI)]);
			this.face(m, ring(1), n, uvs);
			this.face(m, ring(-1), mul(n, -1), uvs);
		}
	}

	/** Flat ring in the plane z, facing the front (-Z). */
	annulus(m, cx, cy, z, r0, r1, segs = 32) {
		for (let i = 0; i < segs; i++) {
			const t0 = (i / segs) * 2 * Math.PI;
			const t1 = ((i + 1) / segs) * 2 * Math.PI;
			const p = (r, t) => [cx + r * Math.cos(t), cy + r * Math.sin(t), z];
			this.face(m, [p(r0, t0), p(r0, t1), p(r1, t1), p(r1, t0)], NZ);
		}
	}

	/** A square plate (side 2·half) with a round hole, in the plane z, facing the front. */
	holePlate(m, cx, cy, z, half, r, segs = 32) {
		// segs is a multiple of 8, so the square's corners fall exactly on ray directions.
		for (let i = 0; i < segs; i++) {
			const ray = (k) => {
				const t = (k / segs) * 2 * Math.PI;
				const c = Math.cos(t);
				const s = Math.sin(t);
				const reach = half / Math.max(Math.abs(c), Math.abs(s));
				return [[cx + r * c, cy + r * s, z], [cx + reach * c, cy + reach * s, z]];
			};
			const [i0, o0] = ray(i);
			const [i1, o1] = ray(i + 1);
			this.face(m, [i0, i1, o1, o0], NZ);
		}
	}

	/**
	 * Front-facing panel x0..x1 × y0..y1 at depth z with openings that all sit in one column
	 * (colX0..colX1). Each opening is { y0, y1 } (rectangular) or also { r } (round, centred in a
	 * square y1 - y0 = colX1 - colX0).
	 */
	panelWithOpenings(m, x0, y0, x1, y1, z, colX0, colX1, openings) {
		this.rect(m, '-z', x0, y0, colX0, y1, z);
		this.rect(m, '-z', colX1, y0, x1, y1, z);
		let cursor = y0;
		for (const o of [...openings].sort((a, b) => a.y0 - b.y0)) {
			this.rect(m, '-z', colX0, cursor, colX1, o.y0, z);
			if (o.r) this.holePlate(m, (colX0 + colX1) / 2, (o.y0 + o.y1) / 2, z, (colX1 - colX0) / 2, o.r);
			cursor = o.y1;
		}
		this.rect(m, '-z', colX0, cursor, colX1, y1, z);
	}

	/** Propeller blades in the plane z (facing front), swept like an axial condenser fan. */
	blades(m, cx, cy, z, rHub, rTip, count, { sweep = 0.7, span = 0.55 } = {}) {
		const steps = 6;
		for (let k = 0; k < count; k++) {
			const base = (k / count) * 2 * Math.PI;
			const edge = (i, side) => {
				const f = i / steps;
				const r = rHub + (rTip - rHub) * f;
				const t = base + sweep * f + side * (0.18 + span * f) * 0.5;
				return [cx + r * Math.cos(t), cy + r * Math.sin(t), z];
			};
			for (let i = 0; i < steps; i++) this.face(m, [edge(i, -1), edge(i + 1, -1), edge(i + 1, 1), edge(i, 1)], NZ);
		}
	}
}

class Model {
	constructor(name) {
		this.name = name;
		this.nodes = [];
	}

	node(name, pivot) {
		if (/[\s.:/[\]]/.test(name)) throw new Error(`node name '${name}' would be rewritten by three.js`);
		if (this.nodes.some((n) => n.name === name)) throw new Error(`duplicate node ${name}`);
		const n = new Node(name, pivot);
		this.nodes.push(n);
		return n;
	}

	bounds() {
		const min = [Infinity, Infinity, Infinity];
		const max = [-Infinity, -Infinity, -Infinity];
		for (const n of this.nodes)
			for (const p of n.parts.values())
				for (let i = 0; i < p.pos.length; i++) {
					min[i % 3] = Math.min(min[i % 3], p.pos[i]);
					max[i % 3] = Math.max(max[i % 3], p.pos[i]);
				}
		return { min, max };
	}
}

// ---------------------------------------------------------------- textures

/** RGBA float canvas with supersampled coverage, enough to paint the few small textures we need. */
class Canvas {
	constructor(w, h, bg = [0, 0, 0, 0]) {
		this.w = w;
		this.h = h;
		this.px = new Float32Array(w * h * 4);
		for (let i = 0; i < w * h; i++) this.px.set(bg, i * 4);
	}

	coverage(x, y, inside, ss) {
		let hit = 0;
		for (let i = 0; i < ss; i++) for (let j = 0; j < ss; j++) if (inside(x + (i + 0.5) / ss, y + (j + 0.5) / ss)) hit++;
		return hit / (ss * ss);
	}

	/** Source-over paint of `color` (sRGB 0-255 + alpha 0-255) wherever inside(x, y) holds. */
	paint(color, inside, ss = 4) {
		for (let y = 0; y < this.h; y++)
			for (let x = 0; x < this.w; x++) {
				const cov = this.coverage(x, y, inside, ss);
				if (!cov) continue;
				const o = (y * this.w + x) * 4;
				const a = (color[3] / 255) * cov;
				const da = this.px[o + 3] / 255;
				const oa = a + da * (1 - a);
				for (let c = 0; c < 3; c++) this.px[o + c] = oa ? (color[c] * a + this.px[o + c] * da * (1 - a)) / oa : color[c];
				this.px[o + 3] = oa * 255;
			}
	}

	/** Punch holes: alpha *= 1 - coverage. Colour stays, so filtered edges keep the sheet's tint. */
	erase(inside, ss = 4) {
		for (let y = 0; y < this.h; y++)
			for (let x = 0; x < this.w; x++) {
				const cov = this.coverage(x, y, inside, ss);
				if (cov) this.px[(y * this.w + x) * 4 + 3] *= 1 - cov;
			}
	}

	async png() {
		const raw = Buffer.alloc(this.w * this.h * 4);
		for (let i = 0; i < raw.length; i++) raw[i] = Math.max(0, Math.min(255, Math.round(this.px[i])));
		return sharp(raw, { raw: { width: this.w, height: this.h, channels: 4 } }).png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
	}
}

const ring = (cx, cy, r0, r1) => (x, y) => {
	const d = Math.hypot(x - cx, y - cy);
	return d >= r0 && d < r1;
};

// Hex perforation: one tile holds two holes (corner + centre) of a hexagonal pattern with pitch P.
const PERF_PITCH = 0.006;
const PERF_TILE = [PERF_PITCH, PERF_PITCH * Math.sqrt(3)];

/** Texture painters, keyed by name. Masks are white so the material colour tints them. */
const TEXTURES = {
	// 32×64 px tile of white sheet with round holes, about 60 % open: dark enough to read as a door,
	// open enough to see the equipment behind it.
	perforated() {
		const c = new Canvas(32, 64, [255, 255, 255, 255]);
		const rx = 0.4 * 32;
		const ry = ((0.4 * PERF_TILE[0]) / PERF_TILE[1]) * 64;
		const centres = [[0, 0], [32, 0], [0, 64], [32, 64], [16, 32]];
		c.erase((x, y) => centres.some(([cx, cy]) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 < 1));
		return c;
	},
	// Aluminium coil fins: fine vertical lines (tile = 4 fins).
	fins() {
		const c = new Canvas(16, 16, [215, 218, 222, 255]);
		c.paint([120, 125, 132, 255], (x) => x % 4 < 1.2);
		c.paint([170, 174, 180, 255], (x) => x % 4 >= 1.2 && x % 4 < 1.8);
		return c;
	},
	// Vent slots: one rounded slot per tile on a white mask.
	slots() {
		const c = new Canvas(16, 32, [255, 255, 255, 255]);
		c.paint([40, 40, 40, 255], (x, y) => {
			const dx = Math.abs(x - 8);
			const dy = Math.abs(y - 16);
			return dx < 3 && (dy < 8 || Math.hypot(dx, dy - 8) < 3);
		});
		return c;
	},
	// Round fan guard: concentric wires, radial spokes, an outer hoop and a centre plate.
	fanGuard() {
		const S = 512;
		const c = new Canvas(S, S, [255, 255, 255, 0]);
		const R = S / 2;
		c.paint([255, 255, 255, 255], (x, y) => {
			const dx = x - R;
			const dy = y - R;
			const d = Math.hypot(dx, dy) / S; // 0 … 0.5
			if (d >= 0.5) return false;
			if (d >= 0.475) return true; // hoop
			if (d < 0.05) return true; // centre plate
			const k = (d - 0.06) / 0.0207;
			if (k > -0.2 && Math.abs(k - Math.round(k)) * 0.0207 < 0.0032) return true; // rings
			const t = Math.atan2(dy, dx);
			const spoke = Math.round((t / (2 * Math.PI)) * 12) * ((2 * Math.PI) / 12);
			return Math.abs(Math.sin(t - spoke)) * d < 0.004; // spokes
		});
		return c;
	},
	// CONTEG EC fan as seen through the CoolTeg door: shroud ring, light impeller, curved blades, hub.
	coolTegFan() {
		const S = 128;
		const R = S / 2;
		const c = new Canvas(S, S, [27, 29, 32, 0]);
		c.paint([58, 62, 67, 255], ring(R, R, 0, R * 0.995));
		for (let k = 0; k < 8; k++) {
			const r0 = R * 0.92 * (1 - k / 8);
			const shade = 154 + (k / 8) * 90;
			const off = R * 0.035 * k;
			c.paint([shade, shade + 4, shade + 8, 255], ring(R - off, R - off, 0, r0), 2);
		}
		for (let blade = 0; blade < 7; blade++) {
			const a = (blade / 7) * Math.PI * 2;
			const pts = Array.from({ length: 12 }, (_, i) => {
				const f = i / 11;
				const r = R * (0.3 + 0.6 * f);
				const t = a + 0.9 * f;
				return [R + Math.cos(t) * r, R + Math.sin(t) * r];
			});
			c.paint([70, 76, 82, 140], (x, y) => pts.some(([px, py]) => Math.hypot(x - px, y - py) < R * 0.035), 2);
		}
		c.paint([91, 97, 104, 255], ring(R, R, 0, R * 0.28));
		c.paint([60, 64, 69, 255], ring(R, R, R * 0.26, R * 0.29));
		return c;
	},
	// G4 filter media behind the CoolTeg rear door: grey with fine horizontal pleats.
	filter() {
		const c = new Canvas(32, 32, [92, 97, 104, 255]);
		c.paint([52, 56, 60, 255], (_, y) => y % 4 < 1);
		return c;
	}
};

const pngCache = new Map();
const texturePng = async (key) => {
	if (!pngCache.has(key)) pngCache.set(key, await TEXTURES[key]().png());
	return pngCache.get(key);
};

// ---------------------------------------------------------------- glTF binary

const ALIGN = (n) => (n + 3) & ~3;

/** Serialise a Model to a .glb buffer: one buffer, one bufferView per accessor/image, REPEAT samplers. */
async function toGlb(model) {
	const json = {
		asset: { version: '2.0', generator: GENERATOR },
		scene: 0,
		scenes: [{ name: model.name, nodes: [0] }],
		nodes: [{ name: model.name, children: [] }],
		meshes: [],
		materials: [],
		accessors: [],
		bufferViews: [],
		buffers: []
	};
	const chunks = [];
	let length = 0;
	const view = (buf, target) => {
		length = ALIGN(length);
		json.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: buf.length, ...(target ? { target } : {}) });
		chunks.push({ offset: length, buf });
		length += buf.length;
		return json.bufferViews.length - 1;
	};
	const accessor = (array, type, componentType, target, minmax) => {
		const buf = Buffer.from(array.buffer, array.byteOffset, array.byteLength);
		const size = { SCALAR: 1, VEC2: 2, VEC3: 3 }[type];
		const acc = { bufferView: view(buf, target), componentType, count: array.length / size, type };
		if (minmax) {
			acc.min = [Infinity, Infinity, Infinity];
			acc.max = [-Infinity, -Infinity, -Infinity];
			for (let i = 0; i < array.length; i++) {
				acc.min[i % 3] = Math.min(acc.min[i % 3], array[i]);
				acc.max[i % 3] = Math.max(acc.max[i % 3], array[i]);
			}
		}
		json.accessors.push(acc);
		return json.accessors.length - 1;
	};

	const materialIndex = new Map();
	const textureIndex = new Map();
	const useTexture = async (key) => {
		if (!textureIndex.has(key)) {
			json.images ??= [];
			json.textures ??= [];
			json.samplers ??= [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }];
			json.images.push({ name: key, mimeType: 'image/png', bufferView: view(await texturePng(key)) });
			json.textures.push({ sampler: 0, source: json.images.length - 1 });
			textureIndex.set(key, json.textures.length - 1);
		}
		return textureIndex.get(key);
	};
	const useMaterial = async (m) => {
		if (!materialIndex.has(m.name)) {
			const pbr = { baseColorFactor: [...linearRgb(m.color), m.opacity ?? 1], metallicFactor: m.metallic, roughnessFactor: m.roughness };
			if (m.texture) pbr.baseColorTexture = { index: await useTexture(m.texture) };
			const def = { name: m.name, pbrMetallicRoughness: pbr };
			if (m.emissive) def.emissiveFactor = linearRgb(m.emissive);
			if (m.alpha) def.alphaMode = m.alpha;
			if (m.alpha === 'MASK') def.alphaCutoff = m.alphaCutoff ?? 0.5;
			if (m.doubleSided) def.doubleSided = true;
			json.materials.push(def);
			materialIndex.set(m.name, json.materials.length - 1);
		}
		return materialIndex.get(m.name);
	};

	for (const node of model.nodes) {
		if (!node.parts.size) continue;
		const origin = node.pivot ?? [0, 0, 0];
		const primitives = [];
		for (const p of node.parts.values()) {
			const pos = new Float32Array(p.pos.length);
			for (let i = 0; i < pos.length; i++) pos[i] = p.pos[i] - origin[i % 3];
			const wide = pos.length / 3 > 65535;
			const indices = accessor(wide ? new Uint32Array(p.idx) : new Uint16Array(p.idx), 'SCALAR', wide ? 5125 : 5123, 34963);
			primitives.push({
				attributes: {
					POSITION: accessor(pos, 'VEC3', 5126, 34962, true),
					NORMAL: accessor(new Float32Array(p.nrm), 'VEC3', 5126, 34962),
					TEXCOORD_0: accessor(new Float32Array(p.uv), 'VEC2', 5126, 34962)
				},
				indices,
				material: await useMaterial(p.mat),
				mode: 4
			});
		}
		json.meshes.push({ name: node.name, primitives });
		const n = { name: node.name, mesh: json.meshes.length - 1 };
		if (node.pivot) n.translation = node.pivot.map((v) => Math.fround(v));
		json.nodes.push(n);
		json.nodes[0].children.push(json.nodes.length - 1);
	}
	const bin = Buffer.alloc(ALIGN(length));
	for (const { offset, buf } of chunks) buf.copy(bin, offset);
	json.buffers.push({ byteLength: bin.length });

	let jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
	jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(ALIGN(jsonBuf.length) - jsonBuf.length, 0x20)]);
	const header = Buffer.alloc(12);
	header.write('glTF', 0, 'ascii');
	header.writeUInt32LE(2, 4);
	header.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + bin.length, 8);
	const chunkHeader = (len, type) => {
		const b = Buffer.alloc(8);
		b.writeUInt32LE(len, 0);
		b.write(type, 4, 'ascii');
		return b;
	};
	return Buffer.concat([header, chunkHeader(jsonBuf.length, 'JSON'), jsonBuf, chunkHeader(bin.length, 'BIN\0'), bin]);
}

// ---------------------------------------------------------------- shared parts

const mm = (v, what) => {
	if (!(v > 0)) throw new Error(`missing ${what}`);
	return v / 1000;
};

/**
 * One door leaf with a frame and a sheet (perforated, glass or solid), facing the front (side 'front')
 * or the rear. x0..x1 × y0..y1 is the leaf; z0..z1 its frame depth; `hinge` is 'x0' or 'x1'.
 */
function doorLeaf(node, { x0, x1, y0, y1, z0, z1, bar, barTB, frame, sheet, hardware, chrome, hinge, handle, side }) {
	node.box(frame, [x0, y0, z0], [x0 + bar, y1, z1]);
	node.box(frame, [x1 - bar, y0, z0], [x1, y1, z1]);
	node.box(frame, [x0 + bar, y1 - barTB, z0], [x1 - bar, y1, z1]);
	node.box(frame, [x0 + bar, y0, z0], [x1 - bar, y0 + barTB, z1]);
	const zs = (z0 + z1) / 2;
	if (sheet) node.rect(sheet, side === 'front' ? '-z' : '+z', x0 + bar, y0 + barTB, x1 - bar, y1 - barTB, zs);
	// Hinges on the hinge edge, standing on the frame's outer face.
	const outer = side === 'front' ? z0 : z1;
	const zIn = side === 'front' ? [outer - 0.006, outer] : [outer, outer + 0.006];
	const hx = hinge === 'x0' ? [x0 + 0.002, x0 + 0.012] : [x1 - 0.012, x1 - 0.002];
	const h = y1 - y0;
	for (const at of h > 1 ? [0.1, 0.5, 0.9] : [0.15, 0.85]) node.box(hardware, [hx[0], y0 + at * h - 0.03, zIn[0]], [hx[1], y0 + at * h + 0.03, zIn[1]]);
	if (handle) {
		// Swing handle on the free edge's frame bar, with a lock cylinder.
		const cx = hinge === 'x0' ? x1 - bar / 2 : x0 + bar / 2;
		const cy = y0 + h * 0.5;
		const hz = side === 'front' ? [outer - 0.01, outer] : [outer, outer + 0.01];
		node.box(hardware, [cx - 0.011, cy - 0.08, hz[0]], [cx + 0.011, cy + 0.08, hz[1]]);
		const face = side === 'front' ? hz[0] : hz[1];
		node.cylinder(chrome, [cx, cy - 0.055, face + (side === 'front' ? -0.001 : 0.001)], Z, 0.006, 0.002, { segs: 16 });
	}
}

// ---------------------------------------------------------------- CONTEG CoolTeg Plus DX30

// Fan centres from the top of the door, read off the DX30 datasheet drawing (five EC fans).
const COOLTEG_FAN_POSITIONS = [0.1, 0.28, 0.46, 0.64, 0.82];

function coolTeg(t) {
	const W = mm(t.dimensions?.width_mm, 'dimensions.width_mm');
	const H = mm(t.dimensions?.height_mm, 'dimensions.height_mm');
	const D = mm(t.dimensions?.depth_mm, 'dimensions.depth_mm');
	const model = new Model('CoolTeg_Plus_DX30');

	const body = material('Body', '#111214', { metallic: 0.35, roughness: 0.55 });
	const frame = material('Door_Frame', '#1d1f22', { metallic: 0.4, roughness: 0.45 });
	const hardware = material('Hardware', '#2f3337', { metallic: 0.6, roughness: 0.4 });
	const chrome = material('Chrome', '#b9bdc1', { metallic: 0.9, roughness: 0.25 });
	const perf = material('Perforated_Sheet', '#16171a', { texture: 'perforated', tile: PERF_TILE, alpha: 'BLEND', doubleSided: true, metallic: 0.35, roughness: 0.5 });
	const housing = material('Fan_Housing', '#1b1d20', { metallic: 0.2, roughness: 0.6 });
	const fanFace = material('Fan_Impeller', '#ffffff', { texture: 'coolTegFan', alpha: 'MASK', metallic: 0.3, roughness: 0.45 });
	const filter = material('Filter', '#ffffff', { texture: 'filter', tile: [0.016, 0.016], metallic: 0, roughness: 0.9 });
	const filterFrame = material('Filter_Frame', '#2a2d31', { metallic: 0.3, roughness: 0.6 });
	const bezel = material('Display_Bezel', '#c9cdd1', { metallic: 0.5, roughness: 0.35 });
	const screen = material('Display_Screen', '#0b1820', { emissive: '#16465a', metallic: 0, roughness: 0.15 });
	const plate = material('Grille_Plate', '#4f5c66', { metallic: 0.4, roughness: 0.5 });
	const slat = material('Grille_Slat', '#79868f', { metallic: 0.5, roughness: 0.4 });

	const plinth = 0.07;
	const top = 0.035; // frame above the doors
	const roofDrop = 0.005; // the roof grille stands on top and sets the overall height
	const side = 0.02;
	const bar = 0.014;
	const recess = 0.045; // depth of the fan / filter bay behind each door

	const shell = model.node('Body');
	shell.box(body, [0, 0, 0], [side, H - top, D]); // right side panel (x = 0)
	shell.box(body, [W - side, 0, 0], [W, H - top, D]); // left side panel
	shell.box(body, [0, H - top, 0], [W, H - roofDrop, D]); // roof
	shell.box(body, [side, 0, 0], [W - side, plinth, D]); // plinth
	shell.box(body, [side, plinth, recess], [W - side, H - top, D - recess], { skip: ['+z'] }); // equipment bay; the filter closes its rear

	// Five EC fans behind the front door.
	const meshX0 = side + bar;
	const meshX1 = W - side - bar;
	const meshW = meshX1 - meshX0;
	const meshTop = H - top - bar;
	const meshH = H - top - plinth - 2 * bar;
	const radius = Math.min(meshW * 0.4, meshH * 0.06);
	const fanX = meshX1 - 0.46 * meshW; // 46 % from the viewer's left
	COOLTEG_FAN_POSITIONS.forEach((at, i) => {
		const fan = model.node(`Fan_${i + 1}`);
		const cy = meshTop - at * meshH;
		const s = radius * 1.12;
		fan.box(housing, [fanX - s, cy - s, recess - 0.012], [fanX + s, cy + s, recess], { skip: ['+z'] });
		fan.rect(fanFace, '-z', fanX - radius, cy - radius, fanX + radius, cy + radius, recess - 0.0125);
	});

	// Doors: framed hex perforation, hinges on the viewer's right (x = 0 side) at the front.
	const doorFront = model.node('Door_Front', [side, 0, 0.006]);
	doorLeaf(doorFront, { x0: side, x1: W - side, y0: plinth, y1: H - top, z0: 0.006, z1: 0.018, bar, barTB: bar, frame, sheet: perf, hardware, chrome, hinge: 'x0', handle: false, side: 'front' });
	const doorRear = model.node('Door_Rear', [W - side, 0, D - 0.006]);
	doorLeaf(doorRear, { x0: side, x1: W - side, y0: plinth, y1: H - top, z0: D - 0.018, z1: D - 0.006, bar, barTB: bar, frame, sheet: perf, hardware, chrome, hinge: 'x1', handle: false, side: 'rear' });

	// Touchscreen controller on the door at the second fan.
	const display = model.node('Display');
	const sy = meshTop - COOLTEG_FAN_POSITIONS[1] * meshH;
	const bw = Math.min(0.15, meshW - 0.02);
	const bh = bw * 0.66;
	display.box(bezel, [W / 2 - bw / 2, sy - bh / 2, 0.001], [W / 2 + bw / 2, sy + bh / 2, 0.0118]);
	display.rect(screen, '-z', W / 2 - bw * 0.43, sy - bh * 0.39, W / 2 + bw * 0.43, sy + bh * 0.39, 0.0005);

	// G4 filter behind the rear door, in three panels.
	const filterNode = model.node('Filter');
	filterNode.rect(filter, '+z', side, plinth, W - side, H - top, D - recess);
	const bayH = H - top - plinth;
	for (const f of [1 / 3, 2 / 3]) filterNode.box(filterFrame, [side, plinth + f * bayH - 0.008, D - recess], [W - side, plinth + f * bayH + 0.008, D - recess + 0.008], { skip: ['-z'] });

	// Pipe and cable entry on the roof, towards the rear.
	const grille = model.node('Grille_Top');
	const zc = D - Math.min(0.13, D * 0.2);
	grille.box(plate, [W * 0.2, H - roofDrop, zc - 0.05], [W * 0.8, H - 0.002, zc + 0.05], { skip: ['-y'] });
	for (const s of [-0.04, -0.024, -0.008, 0.008, 0.024, 0.04]) grille.box(slat, [W * 0.22, H - 0.002, zc + s - 0.003], [W * 0.78, H, zc + s + 0.003], { skip: ['-y'] });

	return { model, dims: [W, H, D] };
}

// ---------------------------------------------------------------- CONTEG CoolOut 25

function coolOut(t) {
	const W = mm(t.dimensions?.width_mm, 'dimensions.width_mm');
	const H = mm(t.dimensions?.height_mm, 'dimensions.height_mm');
	const D = mm(t.dimensions?.depth_mm, 'dimensions.depth_mm');
	const model = new Model('CoolOut_25');
	const casing = material('Casing', t.color ?? '#e4e6e5', { metallic: 0.15, roughness: 0.6 });
	const roofMat = material('Roof', '#eef0ef', { metallic: 0.15, roughness: 0.55 });
	const louvreMat = material('Louvre', '#f1f3f2', { metallic: 0.1, roughness: 0.5 });
	const cavity = material('Fan_Chamber', '#22262a', { metallic: 0.1, roughness: 0.8 });
	const bladeMat = material('Fan_Blade', '#2b2e31', { metallic: 0.2, roughness: 0.6, doubleSided: true });
	const guard = material('Fan_Guard', '#7d8287', { texture: 'fanGuard', alpha: 'BLEND', doubleSided: true, metallic: 0.6, roughness: 0.4 });
	const fins = material('Coil_Fins', '#ffffff', { texture: 'fins', tile: [0.008, 0.008], metallic: 0.6, roughness: 0.45 });
	const steel = material('Galvanised', '#a9aeb3', { metallic: 0.7, roughness: 0.4 });
	const seam = material('Seam', '#9da2a6', { metallic: 0.1, roughness: 0.7 });
	const copper = material('Copper', '#c8734a', { metallic: 0.85, roughness: 0.35 });
	const dark = material('Recess', '#2c3034', { metallic: 0.1, roughness: 0.8 });

	const feetH = 0.08;
	const roofT = 0.025;
	const bodyTop = H - roofT;
	const rearFace = D - 0.05; // the coil, hood and pipe stubs stand proud of it

	const body = model.node('Body');
	body.box(casing, [0.008, feetH, 0.001], [W - 0.008, bodyTop, rearFace], { skip: ['-z'] });
	// Front: the louvred fan section on the viewer's left (high x), a plain service panel on the right.
	const LX0 = 0.49;
	const LX1 = W - 0.094;
	const LY0 = 0.11;
	const LY1 = bodyTop - 0.035;
	body.panelWithOpenings(casing, 0.008, feetH, W - 0.008, bodyTop, 0.001, LX0, LX1, [{ y0: LY0, y1: LY1 }]);
	body.rect(seam, '-z', 0.374, feetH + 0.015, 0.378, bodyTop - 0.015, 0.0005);
	const roof = model.node('Roof');
	roof.box(roofMat, [0, bodyTop, 0], [W, H, D]);

	// Fan chamber behind the louvres with two axial fans.
	const chamberZ = 0.13;
	const chamber = model.node('Fan_Chamber');
	chamber.rect(cavity, '-z', LX0, LY0, LX1, LY1, chamberZ);
	chamber.rect(cavity, '+x', 0.001, LY0, chamberZ, LY1, LX0);
	chamber.rect(cavity, '-x', 0.001, LY0, chamberZ, LY1, LX1);
	chamber.rect(cavity, '+y', LX0, 0.001, LX1, chamberZ, LY0);
	chamber.rect(cavity, '-y', LX0, 0.001, LX1, chamberZ, LY1);
	const fx = (LX0 + LX1) / 2;
	const fr = 0.24;
	[(LY0 + LY1) / 2 + 0.26, (LY0 + LY1) / 2 - 0.26].forEach((fy, i) => {
		const fan = model.node(`Fan_${i + 1}`);
		fan.annulus(cavity, fx, fy, chamberZ - 0.03, fr, fr + 0.025);
		fan.cylinder(cavity, [fx, fy, chamberZ - 0.03], Z, fr + 0.025, 0.06, { caps: false, segs: 32 });
		fan.blades(bladeMat, fx, fy, chamberZ - 0.045, 0.06, fr * 0.95, 4);
		fan.cylinder(dark, [fx, fy, chamberZ - 0.025], Z, 0.06, 0.05, { segs: 20 });
		fan.rect(guard, '-z', fx - fr - 0.02, fy - fr - 0.02, fx + fr + 0.02, fy + fr + 0.02, 0.06);
	});

	// Horizontal louvres, front edge down.
	const louvres = model.node('Louvres');
	const count = 30;
	const pitch = (LY1 - LY0) / count;
	const a = (35 * Math.PI) / 180;
	const blade = [0, Math.sin(a), Math.cos(a)];
	const thick = [0, Math.cos(a), -Math.sin(a)];
	for (let i = 0; i < count; i++) {
		const yc = LY0 + (i + 0.5) * pitch;
		louvres.obox(louvreMat, [(LX0 + LX1) / 2, yc, 0.019], [X, blade, thick], [(LX1 - LX0) / 2 - 0.002, 0.02, 0.0018]);
	}

	// Rear: finned coil behind the fans, the electrical box hood and the refrigerant pipe stubs.
	const coil = model.node('Coil_Rear');
	const CX0 = 0.6;
	const CX1 = W - 0.03;
	coil.box(casing, [CX0, feetH + 0.04, rearFace], [CX1, bodyTop - 0.03, D - 0.012], { skip: ['-z', '+z'] });
	coil.rect(casing, '+z', CX0, feetH + 0.04, CX1, bodyTop - 0.03, D - 0.0125); // frame behind the fins
	coil.rect(fins, '+z', CX0 + 0.012, feetH + 0.052, CX1 - 0.012, bodyTop - 0.042, D - 0.012);
	coil.box(steel, [CX0, feetH, rearFace], [CX1, feetH + 0.04, D - 0.008], { skip: ['-z'] });

	const box = model.node('Electrical_Box');
	const HX0 = 0.04;
	const HX1 = 0.56;
	const HY0 = 0.72;
	const HY1 = bodyTop - 0.06;
	box.box(casing, [HX0, HY0, rearFace], [HX1, HY1, D - 0.004], { skip: ['-z'] });
	for (let i = 0; i < 7; i++) {
		const y = HY0 + 0.05 + i * 0.022;
		box.box(casing, [HX0 + 0.03, y, D - 0.004], [HX1 - 0.03, y + 0.008, D], { skip: ['-z'] });
		box.rect(dark, '+z', HX0 + 0.03, y + 0.008, HX1 - 0.03, y + 0.02, D - 0.0035);
	}
	body.rect(seam, '+z', 0.01, 0.698, 0.58, 0.702, rearFace + 0.0005);

	const pipes = model.node('Pipe_Stubs');
	pipes.rect(dark, '+z', 0.045, 0.37, 0.105, 0.5, rearFace + 0.0005);
	pipes.cylinder(copper, [0.075, 0.465, rearFace + 0.02], Z, 0.011, 0.04, { segs: 16 });
	pipes.cylinder(copper, [0.075, 0.405, rearFace + 0.02], Z, 0.008, 0.04, { segs: 16 });

	const feet = model.node('Feet');
	for (const cx of [0.33, W - 0.33]) feet.box(steel, [cx - 0.035, 0, 0.03], [cx + 0.035, feetH, D - 0.03]);

	return { model, dims: [W, H, D] };
}

// ---------------------------------------------------------------- Mitsubishi Electric PUHZ-ZRP

function puhz(t) {
	const W = mm(t.dimensions?.width_mm, 'dimensions.width_mm');
	const H = mm(t.dimensions?.height_mm, 'dimensions.height_mm');
	const D = mm(t.dimensions?.depth_mm, 'dimensions.depth_mm');
	const fans = H > 1.1 ? 2 : 1;
	const model = new Model('PUHZ_ZRP');
	const casing = material('Casing', t.color ?? '#d8dfe0', { metallic: 0.15, roughness: 0.55 });
	const cavity = material('Fan_Bore', '#3a3f44', { metallic: 0.1, roughness: 0.8 });
	const bladeMat = material('Fan_Blade', '#2b2e31', { metallic: 0.2, roughness: 0.6, doubleSided: true });
	const guard = material('Fan_Guard', '#eef0f0', { texture: 'fanGuard', alpha: 'BLEND', doubleSided: true, metallic: 0.2, roughness: 0.5 });
	const fins = material('Coil_Fins', '#ffffff', { texture: 'fins', tile: [0.008, 0.008], metallic: 0.6, roughness: 0.45 });
	const steel = material('Galvanised', '#a9aeb3', { metallic: 0.7, roughness: 0.4 });
	const seam = material('Seam', '#a3abad', { metallic: 0.1, roughness: 0.7 });
	const recess = material('Recess', '#5c6366', { metallic: 0.1, roughness: 0.8 });
	const badgeRed = material('Badge_Red', '#c8102e', { metallic: 0, roughness: 0.5 });
	const badgeWhite = material('Badge_Plate', '#f7f7f5', { metallic: 0, roughness: 0.5 });

	const feetH = 0.03;
	const topT = 0.02;
	const front = 0.012; // the fan guards and their rims stand proud of the front panel
	const back = D - 0.008; // the rear coil guard stands proud of the back
	const sideX = W - 0.008; // the side coil cover stands proud of the left side
	const servW = 0.27 * (W / 0.95); // service panel on the viewer's right (x near 0)

	const body = model.node('Body');
	body.box(casing, [0, feetH, front], [sideX, H - topT, back], { skip: ['-z'] });
	body.box(casing, [0, H - topT, 0], [W, H, D]); // top panel

	// Front panel with the fan opening(s) in the fan section.
	const fanW = sideX - servW;
	const r = fans === 1 ? Math.min(0.24, fanW * 0.4) : Math.min(0.27, fanW * 0.38);
	const fx = servW + fanW / 2;
	const fys = fans === 1 ? [feetH + (H - topT - feetH) * 0.46] : [H - topT - 0.33, feetH + 0.33];
	const half = r + 0.03;
	body.panelWithOpenings(casing, 0, feetH, sideX, H - topT, front, fx - half, fx + half, fys.map((y) => ({ y0: y - half, y1: y + half, r })));
	// Service panel seams, piping cover, carrying handle recess and a plain red badge (no logo).
	body.rect(seam, '-z', servW - 0.002, feetH + 0.01, servW + 0.002, H - topT - 0.01, front - 0.0005);
	body.rect(seam, '-z', 0.01, feetH + 0.16, servW - 0.002, feetH + 0.164, front - 0.0005);
	const hy = feetH + (H - feetH) * 0.62;
	body.rect(recess, '-z', 0.025, hy - 0.018, 0.095, hy + 0.018, front - 0.0005);
	const bx = servW / 2;
	body.rect(badgeWhite, '-z', bx - 0.045, H - topT - 0.19, bx + 0.045, H - topT - 0.07, front - 0.0005);
	body.rect(badgeRed, '-z', bx - 0.035, H - topT - 0.15, bx + 0.035, H - topT - 0.08, front - 0.001);

	fys.forEach((fy, i) => {
		const fan = model.node(`Fan_${i + 1}`);
		fan.cylinder(cavity, [fx, fy, 0.075], Z, r, 0.15, { caps: false, inside: true, segs: 32 });
		fan.rect(cavity, '-z', fx - r, fy - r, fx + r, fy + r, 0.15);
		fan.blades(bladeMat, fx, fy, 0.085, 0.06, r * 0.93, 3);
		fan.cylinder(bladeMat, [fx, fy, 0.11], Z, 0.06, 0.07, { segs: 20 });
		const g = model.node(`Fan_Guard_${i + 1}`);
		g.annulus(casing, fx, fy, 0, r, r + 0.016);
		g.cylinder(casing, [fx, fy, front / 2], Z, r + 0.016, front, { caps: false, segs: 32 });
		g.rect(guard, '-z', fx - r, fy - r, fx + r, fy + r, 0.004);
	});

	// Finned coil behind a wire guard on the rear and behind a slotted cover on the left side.
	const coilRear = model.node('Coil_Rear');
	const RX0 = servW * 0.75;
	const RX1 = sideX - 0.03;
	const RY0 = feetH + 0.06;
	const RY1 = H - topT - 0.07;
	coilRear.rect(fins, '+z', RX0, RY0, RX1, RY1, back + 0.0005);
	for (let i = 0; i <= 4; i++) {
		const x = RX0 + ((RX1 - RX0) * i) / 4;
		coilRear.box(casing, [x - 0.004, RY0, back], [x + 0.004, RY1, D], { skip: ['-z'] });
	}
	for (let i = 0; i <= 3; i++) {
		const y = RY0 + ((RY1 - RY0) * i) / 3;
		coilRear.box(casing, [RX0, y - 0.004, back], [RX1, y + 0.004, D], { skip: ['-z'] });
	}
	const coilSide = model.node('Coil_Side');
	const SZ0 = 0.03;
	const SZ1 = D - 0.03;
	coilSide.rect(fins, '+x', SZ0, RY0, SZ1, RY1, sideX + 0.0005);
	for (let i = 0; i <= 4; i++) {
		const z = SZ0 + ((SZ1 - SZ0) * i) / 4;
		coilSide.box(casing, [sideX, RY0, z - 0.008], [W, RY1, z + 0.008], { skip: ['-x'] });
	}
	for (const f of [0, 0.25, 0.5, 0.75, 1]) {
		const y = RY0 + (RY1 - RY0) * f;
		coilSide.box(casing, [sideX, y - 0.01, SZ0], [W, y + 0.01, SZ1], { skip: ['-x'] });
	}

	// Two installation feet rails, front to back, 600 mm apart.
	const feet = model.node('Feet');
	for (const cx of [W / 2 - 0.3, W / 2 + 0.3]) {
		feet.box(steel, [cx - 0.03, 0, 0.005], [cx + 0.03, 0.004, D - 0.005]);
		feet.box(steel, [cx - 0.004, 0.004, 0.005], [cx + 0.004, feetH, D - 0.005]);
	}

	return { model, dims: [W, H, D] };
}

// ---------------------------------------------------------------- CONTEG iSEVEN Ri7 racks

const DOOR_KINDS = ['perforated', 'split-perforated', 'glass', 'solid', 'none'];

/** Default door set of the generated Ri7: perforated front, perforated rear (split on 800 mm). */
const ri7Doors = (t) => ({
	front: t.doors?.front ?? 'perforated',
	rear: t.doors?.rear ?? (t.outer_width_mm >= 800 ? 'split-perforated' : 'perforated'),
	perforation_percent: t.doors?.perforation_percent ?? 86
});

function ri7(t) {
	const W = mm(t.outer_width_mm, 'outer_width_mm');
	const H = mm(t.outer_height_mm, 'outer_height_mm');
	const D = mm(t.outer_depth_mm, 'outer_depth_mm');
	const doors = ri7Doors(t);
	const model = new Model('iSEVEN_Ri7');
	// RAL 9005 renders as a void; use the same lifted black as the CoolTeg so a row matches.
	const colour = t.color && luminance(t.color) > luminance('#111214') ? t.color : '#111214';
	const light = luminance(colour) > 0.2;
	const black = material('Body', colour, { metallic: 0.3, roughness: 0.55 });
	const plinthMat = material('Plinth', light ? '#9a9c9e' : '#0b0b0c', { metallic: 0.3, roughness: 0.7 });
	const vents = material('Vent_Slots', colour, { texture: 'slots', tile: [0.008, 0.042], metallic: 0.3, roughness: 0.55 });
	const ventsTop = material('Vent_Plate', light ? '#c4c6c8' : '#1c1d20', { texture: 'slots', tile: [0.008, 0.016], metallic: 0.3, roughness: 0.6 });
	const plate = material('Cable_Entry', light ? '#bfc1c3' : '#2a2c30', { metallic: 0.3, roughness: 0.6 });
	const brush = material('Cable_Brush', '#060607', { metallic: 0, roughness: 0.95 });
	const hardware = material('Hardware', '#2a2d31', { metallic: 0.6, roughness: 0.35 });
	const chrome = material('Chrome', '#c4c8cc', { metallic: 0.9, roughness: 0.25 });
	const sheets = {
		perforated: material('Perforated_Sheet', colour, { texture: 'perforated', tile: PERF_TILE, alpha: 'BLEND', doubleSided: true, metallic: 0.3, roughness: 0.55 }),
		glass: material('Glass', '#9fb0b8', { alpha: 'BLEND', opacity: 0.22, doubleSided: true, metallic: 0, roughness: 0.05 }),
		solid: black
	};

	const side = 0.02; // side panel and frame
	const plinthH = 0.03;
	const floorY = 0.075; // top of the base frame
	const roofY0 = H - 0.045;
	const roofY1 = H - 0.003; // the cable-entry and vent plates on top set the height
	const ring = 0.03; // depth of the front and rear door rings

	const frame = model.node('Frame');
	frame.box(plinthMat, [0.015, 0, 0.015], [W - 0.015, plinthH, D - 0.015], { skip: ['+y'] });
	frame.box(black, [0, plinthH, 0], [W, floorY, D]); // base frame and floor
	frame.box(black, [0, roofY0, 0], [W, roofY1, D], { faces: { '-z': vents, '+z': vents } }); // roof frame with vent strips
	for (const [x0, x1] of [[side, side + 0.025], [W - side - 0.025, W - side]])
		for (const [z0, z1] of [[ring, ring + 0.025], [D - ring - 0.025, D - ring]]) frame.box(black, [x0, floorY, z0], [x1, roofY0, z1]);
	model.node('Side_Right').box(black, [0, floorY, 0], [side, roofY0, D]); // x = 0, viewer's right from the front
	model.node('Side_Left').box(black, [W - side, floorY, 0], [W, roofY0, D]);

	// Roof: front ventilation plate and rear 300 × 100 mm cable entry with a brush strip.
	const roof = model.node('Roof_Cable_Entry');
	const ventD = Math.min(0.2, D * 0.25);
	roof.box(black, [W / 2 - 0.2, roofY1, 0.08], [W / 2 + 0.2, H - 0.0005, 0.08 + ventD], { skip: ['-y'], faces: { '+y': ventsTop } });
	roof.box(plate, [W / 2 - 0.15, roofY1, D - 0.16], [W / 2 + 0.15, H - 0.0005, D - 0.06], { skip: ['-y'] });
	roof.rect(brush, '+y', W / 2 - 0.13, D - 0.12, W / 2 + 0.13, D - 0.1, H);

	// Doors sit 12 mm inside the frame ring so the handles stay within the outer box.
	const y0 = floorY + 0.002;
	const y1 = roofY0 - 0.002;
	const leafBase = { y0, y1, bar: 0.035, barTB: 0.045, frame: black, hardware, chrome };
	const names = [];
	const addDoor = (kind, where) => {
		if (!kind || kind === 'none') return;
		if (!DOOR_KINDS.includes(kind)) throw new Error(`unknown door kind ${kind}`);
		const sheet = sheets[kind.replace('split-', '')];
		const zs = where === 'front' ? { z0: 0.012, z1: ring } : { z0: D - ring, z1: D - 0.012 };
		const pz = where === 'front' ? 0.012 : D - 0.012;
		const X0 = side + 0.002;
		const X1 = W - side - 0.002;
		const name = where === 'front' ? 'Door_Front' : 'Door_Rear';
		if (kind.startsWith('split-')) {
			// Two leaves meeting in the middle; the right-hand leaf (as seen from that side) has the handle.
			const lowLeaf = { x0: X0, x1: W / 2 - 0.001, hinge: 'x0' };
			const highLeaf = { x0: W / 2 + 0.001, x1: X1, hinge: 'x1' };
			// From the front, x = 0 is on the viewer's right; from the rear it is on the left.
			const leaves = where === 'front' ? [['Right', lowLeaf], ['Left', highLeaf]] : [['Left', lowLeaf], ['Right', highLeaf]];
			for (const [hand, leaf] of leaves) {
				const n = model.node(`${name}_${hand}`, [leaf.hinge === 'x0' ? leaf.x0 : leaf.x1, 0, pz]);
				doorLeaf(n, { ...leafBase, ...zs, ...leaf, sheet, handle: hand === 'Right', side: where });
				names.push(n.name);
			}
		} else {
			// Single leaf hinged on the right as seen from that side: x = 0 at the front, x = width at the rear.
			const hinge = where === 'front' ? 'x0' : 'x1';
			const n = model.node(name, [hinge === 'x0' ? X0 : X1, 0, pz]);
			doorLeaf(n, { ...leafBase, ...zs, x0: X0, x1: X1, sheet, hinge, handle: true, side: where });
			names.push(n.name);
		}
	};
	addDoor(doors.front, 'front');
	addDoor(doors.rear, 'rear');

	// The template records the door set and colour the model shows (RAL 9005 unless it says otherwise).
	return { model, dims: [W, H, D], fields: { color: t.color ?? '#0a0a0a', doors }, doorNodes: names };
}

// ---------------------------------------------------------------- catalogue of generated templates

const TARGETS = [
	{ kind: 'device', match: /^conteg\/coolteg-plus-dx30-/, build: coolTeg },
	{ kind: 'device', match: /^conteg\/coolout-25$/, build: coolOut },
	{ kind: 'device', match: /^mitsubishi-electric\/ac-puhz-zrp/, build: puhz },
	{ kind: 'rack', match: /^conteg\/ri7-/, build: ri7 }
];

// ---------------------------------------------------------------- YAML

const keyOf = (pair) => (pair.key && typeof pair.key === 'object' ? pair.key.value : pair.key);
const rank = (key) => {
	const i = KEY_ORDER.indexOf(key);
	return i < 0 ? Infinity : i;
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Set top-level keys through the YAML Document API so comments, quoting and the order of other keys
 * survive. New keys go where scripts/lib/repo.mjs KEY_ORDER puts them. Returns the new text.
 */
function patchYaml(src, patch) {
	const doc = YAML.parseDocument(src);
	const width = [120, 0, 80, 100].find((w) => doc.toString({ lineWidth: w }) === src) ?? 120;
	const items = doc.contents.items;
	for (const [key, value] of Object.entries(patch)) {
		const i = items.findIndex((p) => keyOf(p) === key);
		if (i >= 0) {
			if (!same(doc.get(key, false)?.toJSON?.() ?? doc.get(key), value)) items[i].value = doc.createNode(value);
			continue;
		}
		const at = items.findIndex((p) => rank(keyOf(p)) > rank(key));
		items.splice(at < 0 ? items.length : at, 0, doc.createPair(key, value));
	}
	return doc.toString({ lineWidth: width });
}

// ---------------------------------------------------------------- main

const { values: opts, positionals } = parseArgs({ allowPositionals: true, options: { check: { type: 'boolean', default: false } } });
const prefixes = positionals.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, ''));
const rel = (p) => relative(ROOT, p).split(sep).join('/');

let written = 0;
let stale = 0;
let total = 0;
for (const target of TARGETS) {
	for (const t of listTemplates(target.kind)) {
		if (!target.match.test(`${t.manufacturer}/${t.slug}`) || !existsSync(t.file)) continue;
		if (prefixes.length && !prefixes.some((p) => rel(t.dir).startsWith(p))) continue;
		total++;
		const src = readFileSync(t.file, 'utf8');
		const data = YAML.parse(src);
		const { model, dims, fields, doorNodes } = target.build(data);

		// Every model must fill the template's outer box exactly (the viewer scales it to the asset).
		const { min, max } = model.bounds();
		for (let a = 0; a < 3; a++)
			if (Math.abs(min[a]) > 0.001 || Math.abs(max[a] - dims[a]) > 0.001)
				throw new Error(`${rel(t.file)}: model bounds ${min.map((v) => v.toFixed(4))} – ${max.map((v) => v.toFixed(4))} do not match ${dims}`);

		const glb = await toGlb(model);
		const info = { method: 'generated', credit: GENERATOR };
		if (doorNodes?.length) info.layers = { doors: doorNodes };
		const patch = { ...fields, model_3d: MODEL_FILE, model_3d_info: info };
		const yaml = patchYaml(src, patch);

		const glbPath = join(t.dir, MODEL_FILE);
		const glbChanged = !existsSync(glbPath) || !readFileSync(glbPath).equals(glb);
		const yamlChanged = yaml !== src;
		if (!glbChanged && !yamlChanged) continue;
		if (opts.check) {
			stale++;
			console.log(`✖ ${rel(t.dir)}: ${[glbChanged && MODEL_FILE, yamlChanged && t.file.split(sep).pop()].filter(Boolean).join(' and ')} out of date`);
			continue;
		}
		if (glbChanged) writeFileSync(glbPath, glb);
		if (yamlChanged) writeFileSync(t.file, yaml);
		written++;
		console.log(`~ ${rel(glbPath)} (${(glb.length / 1024).toFixed(0)} KB)`);
	}
}
if (opts.check) {
	console.log(`${total} generated models checked: ${stale} out of date.${stale ? ' Run npm run models.' : ''}`);
	if (stale) process.exit(1);
} else console.log(written ? `Updated ${written} of ${total} generated models.` : `All ${total} generated models are up to date.`);
