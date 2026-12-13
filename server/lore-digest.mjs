import { SaxesParser } from 'saxes';
import { threadTree } from '../public/threading.js';
import { loreLink } from './lore.mjs';
import { AppError } from './mail.mjs';

const ATOM = 'http://www.w3.org/2005/Atom';
const THREAD = 'http://purl.org/syndication/thread/1.0';
const MAX_BYTES = 2 * 1024 * 1024;

function messageLink(href, feedUrl) {
  try { return loreLink(new URL(href, feedUrl).href); } catch { return null; }
}

function parseFeed(xml, feedUrl) {
  const parser = new SaxesParser({ xmlns: true });
  const entries = [];
  let depth = 0, entry, field, text, author = false;
  parser.on('doctype', () => { throw new Error('Unexpected document type'); });
  parser.on('opentag', tag => {
    depth++;
    if (depth === 1 && (tag.uri !== ATOM || tag.local !== 'feed')) throw new Error('Not an Atom feed');
    if (depth === 2 && tag.uri === ATOM && tag.local === 'entry') entry = {};
    if (!entry) return;
    if (depth === 3 && tag.uri === ATOM && tag.local === 'author') author = true;
    if (depth === 3 && tag.uri === ATOM && tag.local === 'link') {
      const { href, rel } = tag.attributes;
      if (href && (!rel || rel.value === 'alternate')) entry.link ??= messageLink(href.value, feedUrl);
    }
    if (depth === 3 && tag.uri === THREAD && tag.local === 'in-reply-to' && tag.attributes.href) {
      entry.parent ??= messageLink(tag.attributes.href.value, feedUrl)?.messageId;
    }
    if (tag.uri === ATOM && ((depth === 3 && ['title', 'updated'].includes(tag.local)) ||
        (depth === 4 && author && tag.local === 'name'))) {
      field = { name: tag.local, depth };
      text = '';
    }
  });
  const append = value => { if (field) text += value; };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    if (field?.depth === depth) {
      entry[field.name] = text.replace(/\s+/g, ' ').trim().slice(0, 1024);
      field = null;
    }
    if (depth === 3) author = false;
    if (depth === 2 && entry) {
      const date = Date.parse(entry.updated);
      if (entry.link && Number.isFinite(date)) {
        entries.push({
          messageId: entry.link.messageId, url: entry.link.url, inReplyTo: entry.parent,
          subject: entry.title || '(no subject)', author: entry.name || '', date
        });
      }
      if (entries.length > 100) throw new Error('Too many feed entries');
      entry = null;
    }
    depth--;
  });
  parser.write(xml).close();
  return entries;
}

async function fetchFeed(list, fetcher) {
  const url = `https://lore.kernel.org/${list}/new.atom`;
  try {
    const response = await fetcher(url, {
      redirect: 'error', signal: AbortSignal.timeout(12000), headers: { Accept: 'application/atom+xml' }
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { list, error: `Lore returned HTTP ${response.status}.` };
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_BYTES) return { list, error: 'Feed exceeds 2 MiB.' };
      chunks.push(chunk);
    }
    return { list, entries: parseFeed(Buffer.concat(chunks).toString('utf8'), url) };
  } catch {
    return { list, error: 'Could not read the Atom feed from lore.' };
  }
}

export async function fetchLoreDigest(lists, fetcher = fetch) {
  if (!Array.isArray(lists) || !lists.length || lists.length > 8 ||
      lists.some(list => typeof list !== 'string' || !/^[\w-]{1,80}$/.test(list))) {
    throw new AppError('Choose between one and eight lore lists.');
  }
  const feeds = await Promise.all([...new Set(lists)].map(list => fetchFeed(list, fetcher)));
  const messages = new Map();
  const coverage = feeds.map(({ list, entries, error }) => {
    if (error) return { list, error };
    const unique = new Map(entries.map(entry => [entry.messageId, entry]));
    for (const entry of unique.values()) {
      const previous = messages.get(entry.messageId);
      if (previous) {
        previous.lists.push(list);
        previous.inReplyTo ||= entry.inReplyTo;
      } else messages.set(entry.messageId, { ...entry, lists: [list] });
    }
    const dates = [...unique.values()].map(entry => entry.date);
    return { list, count: dates.length, oldest: dates.length ? Math.min(...dates) : null, newest: dates.length ? Math.max(...dates) : null };
  });

  // shortcut: Atom supplies only the immediate parent, so threads can split at gaps in feed ancestry.
  const threads = [];
  let group;
  for (const { node, depth } of threadTree([...messages.values()])) {
    if (depth === 0) {
      group = [];
      threads.push(group);
    }
    if (node.message) group.push(node.message);
  }
  return {
    coverage,
    threads: threads.map(group => ({
      subject: group[0].subject, author: group[0].author, url: group[0].url,
      date: Math.max(...group.map(entry => entry.date)), count: group.length,
      lists: [...new Set(group.flatMap(entry => entry.lists))],
      patch: group.some(entry => /\[[^\]]*\bPATCH\b/i.test(entry.subject))
    })).sort((a, b) => b.date - a.date)
  };
}
