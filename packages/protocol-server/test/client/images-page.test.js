// ImagesPage render test against recorded server responses (list, detail drawer, owners).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createImages } from '../../server/images/index.js';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage } from './harness.js';

const images = loadFixture('images');
const detail = loadFixture('image-detail');
const me = loadFixture('me');
const img = detail.body;
const ref = img.refs[0].ref;
const repo = ref.slice(0, ref.lastIndexOf(':'));
const shortId = (id) => id.replace(/^sha256:/, '').slice(0, 12);

/** GET /images/repos/<repo>/owners as produced by the real server function (registry store stubbed). */
async function ownersResponse() {
  const svc = createImages({ team: { images: {}, repos: { getOwners: async () => [img.uploadedBy.email] } } });
  return svc.getOwners(repo);
}

async function fixtures(listBody = images.body) {
  return fixtureFetch({
    'GET /api/sim/images': listBody,
    [`GET /api/sim/images/${encodeURIComponent(ref)}`]: detail,
    [`GET /api/sim/images/repos/${repo}/owners`]: await ownersResponse(),
    'GET /api/sim/me': me,
  });
}

test('ImagesPage: list rows and the detail drawer (uploader as email, metadata preview, tag history)', async () => {
  assert.equal(typeof img.uploadedBy, 'object', 'recorded uploadedBy is an object { id, email }');
  assert.ok(img.tagHistory.length > 0, 'recorded image has a tag history entry');
  const r = await renderPage('pages/ImagesPage.jsx', { hash: '#/images', fetch: await fixtures() });
  try {
    const row = await r.waitFor(() => r.query('.img-row'));
    const rowText = r.textOf(row);
    assert.ok(rowText.includes(ref), rowText);
    assert.ok(rowText.includes(shortId(img._id)), rowText);
    assert.ok(rowText.includes(img.uploadedBy.email), 'uploader shown as email');
    assert.ok(rowText.includes(`${img.metadata.serverName} / ${img.metadata.releaseVersion}`), rowText);
    assert.ok(!r.text().includes('[object Object]'));

    await r.click(row);
    const drawer = await r.waitFor(() => {
      const d = r.query('.img-drawer');
      return d && r.textOf(d).includes('작업자') ? d : null;
    });
    const text = r.textOf(drawer);
    // Key/value block: uploader is the email of { id, email }.
    const dts = r.queryAll('.img-drawer dt');
    const uploaderDt = dts.find((dt) => r.textOf(dt) === '업로더');
    assert.ok(uploaderDt, 'uploader row');
    assert.equal(r.textOf(uploaderDt.nextElementSibling), img.uploadedBy.email);
    assert.equal(r.textOf(dts.find((dt) => r.textOf(dt) === '플랫폼').nextElementSibling), img.platform);
    // Metadata preview (JSON tree, first level open).
    const json = r.textOf(r.query('.img-drawer .json-view'));
    assert.ok(json.includes('"serverName"') && json.includes(`"${img.metadata.serverName}"`), json);
    assert.ok(json.includes(`"${img.metadata.releaseVersion}"`), json);
    // Tag history: ref, actor email and the previous image id.
    const history = r.queryAll('.img-drawer li').map((li) => r.textOf(li));
    const h = img.tagHistory[0];
    assert.ok(history.some((s) => s.includes(h.ref) && s.includes(h.by) && s.includes(shortId(h.previousId))), JSON.stringify(history));
    // Owners editor loaded from the owners API; the owner may edit.
    await r.waitFor(() => r.query('.img-drawer textarea')?.value === img.uploadedBy.email);
    assert.equal(r.query('.img-drawer textarea').disabled, false);
    assert.ok(!text.includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('ImagesPage: many derived rows at a narrow width, English', async () => {
  const base = images.body.items[0];
  const items = Array.from({ length: 40 }, (_, i) => {
    const row = clone(base);
    row._id = `sha256:${String(i).padStart(4, '0')}${base._id.slice(11)}`;
    row.id = row._id;
    row.refs = [{ ...row.refs[0], ref: `${repo}:derived-${i}` }];
    return row;
  });
  const r = await renderPage('pages/ImagesPage.jsx', { hash: '#/images', width: 480, lang: 'en', fetch: await fixtures({ items }) });
  try {
    await r.waitFor(() => r.queryAll('.img-row').length > 0);
    assert.ok(r.text().includes('40 images'), r.text().slice(0, 300));
    const first = r.textOf(r.query('.img-row'));
    assert.ok(first.includes(`${repo}:derived-0`) && first.includes(base.uploadedBy.email), first);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
