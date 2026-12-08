import { bodySnippet } from '../dom.js';
import { stripMarkdown } from '../markdown.js';
import { frameDoc } from './resolve.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

/* ---------- frame annotation (marks / element outlines) ---------- */

export function clearDocMarks(doc) {
  const marks = doc.querySelectorAll('mark.ark-mark, tspan.ark-mark');
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i];
    const p = m.parentNode;
    while (m.firstChild) p.insertBefore(m.firstChild, m);
    p.removeChild(m);
  }
  const els = doc.querySelectorAll('.ark-el-anchor');
  for (let j = 0; j < els.length; j++) {
    els[j].classList.remove('ark-el-anchor', 'ark-flash');
    els[j].removeAttribute('data-ark-comment');
  }
  doc.body.normalize();
}

// Wrap [s, e) of one text node in a comment mark. splitText keeps the
// leading part on the original node, so processing segments in reverse
// document order leaves earlier offsets valid.
function wrapTextNodeSegment(doc, node, s, e, topId, title) {
  const len = node.nodeValue.length;
  s = Math.max(0, Math.min(s, len));
  e = Math.max(s, Math.min(e, len));
  if (s === e) return;
  const target = s > 0 ? node.splitText(s) : node;
  if (e - s < target.nodeValue.length) target.splitText(e - s);
  // An HTML <mark> inside SVG <text> is not rendered and hides the wrapped
  // text with it, so text under an SVG parent gets an SVG <tspan> instead.
  // SVG elements have no title property, and a <title> child would add its
  // text to docTextIndex and shift offsets, so SVG marks have no hover text
  // (SVG element anchors in markDocElement have none either).
  const inSvg = target.parentNode.namespaceURI === SVG_NS;
  const mark = inSvg ? doc.createElementNS(SVG_NS, 'tspan') : doc.createElement('mark');
  // className is a read-only SVGAnimatedString on SVG elements.
  mark.setAttribute('class', 'ark-mark');
  mark.setAttribute('data-ark-comment', topId);
  if (!inSvg) mark.title = title;
  target.parentNode.insertBefore(mark, target);
  mark.appendChild(target);
}

export function wrapDocRange(doc, index, start, end, top) {
  const title = 'コメント: ' + bodySnippet(stripMarkdown(top.body));
  const segs = [];
  for (let i = 0; i < index.nodes.length; i++) {
    const entry = index.nodes[i];
    if (entry.end <= start || entry.start >= end) continue;
    segs.push({
      node: entry.node,
      s: Math.max(0, start - entry.start),
      e: Math.min(entry.end, end) - entry.start,
    });
  }
  for (let j = segs.length - 1; j >= 0; j--) {
    try {
      wrapTextNodeSegment(doc, segs[j].node, segs[j].s, segs[j].e, top.id, title);
    } catch (e) {
      // Overlapping ranges can invalidate a segment; skip it rather than
      // losing the whole render.
    }
  }
}

export function markDocElement(el, top) {
  el.classList.add('ark-el-anchor');
  el.setAttribute('data-ark-comment', top.id);
  if (!el.title) el.title = 'コメント: ' + bodySnippet(stripMarkdown(top.body));
}

export function docJumpTo(topId) {
  const doc = frameDoc();
  if (!doc) return;
  const el = doc.querySelector('[data-ark-comment="' + topId + '"]');
  if (!el) return;
  if (typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  el.classList.add('ark-flash');
  setTimeout(function () { el.classList.remove('ark-flash'); }, 1500);
}
