'use strict';
/**
 * Dateityp am tatsächlichen Inhalt erkennen („Magic Bytes“) statt dem Content-Type des Absenders zu glauben.
 * Uploads, deren Inhalt nicht zum angegebenen Typ passt, werden abgelehnt.
 */
const fsp = require('fs').promises;

function sniff(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.toString('latin1', 0, 6) === 'GIF87a' || b.toString('latin1', 0, 6) === 'GIF89a') return 'image/gif';
  if (b.toString('latin1', 4, 8) === 'ftyp') {
    const brand = b.toString('latin1', 8, 12);
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  const head = b.toString('utf8', 0, Math.min(b.length, 1024)).replace(/^﻿/, '').trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'image/svg+xml';
  return null;
}

/** Passt der Inhalt zum erwarteten Typ? (MP4/MOV werden gleich behandelt – beides ISO-Container) */
function matches(found, expected) {
  if (!found) return false;
  if (found === expected) return true;
  const iso = ['video/mp4', 'video/quicktime'];
  return iso.includes(found) && iso.includes(expected);
}

async function checkFile(file, expected) {
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(1024);
    const { bytesRead } = await fh.read(buf, 0, 1024, 0);
    const found = sniff(buf.subarray(0, bytesRead));
    if (!matches(found, expected)) return false;
    if (expected === 'image/svg+xml') { // SVG: keine Skripte, keine externen Entitäten
      const text = (await fsp.readFile(file, 'utf8')).slice(0, 5 * 1024 * 1024);
      if (/<script[\s>]|<!ENTITY|\son[a-z]+\s*=|javascript:/i.test(text)) return false;
    }
    return true;
  } finally {
    await fh.close();
  }
}

module.exports = { sniff, matches, checkFile };
