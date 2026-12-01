'use strict';

// EMVCo QRIS helpers: static merchant QRIS -> dynamic QRIS with a fixed amount.

/** CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF), 4 uppercase hex chars, as QRIS tag 63 requires. */
function crc16(text) {
  let crc = 0xffff;
  for (const byte of Buffer.from(text, 'utf8')) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function parseTlv(payload) {
  const fields = [];
  let i = 0;
  while (i < payload.length) {
    const tag = payload.slice(i, i + 2);
    const lenText = payload.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenText)) throw new Error(`Malformed QRIS at position ${i}`);
    const value = payload.slice(i + 4, i + 4 + Number(lenText));
    if (value.length !== Number(lenText)) throw new Error(`QRIS truncated at tag ${tag}`);
    fields.push([tag, value]);
    i += 4 + value.length;
  }
  return fields;
}

const tlv = (tag, value) => tag + String(value.length).padStart(2, '0') + value;

/** Throws when the CRC at the end of the string does not match its content. */
function assertValid(qris) {
  const text = String(qris || '').trim();
  if (!/6304[0-9A-Fa-f]{4}$/.test(text)) throw new Error('QRIS does not end with a CRC tag (6304xxxx).');
  if (crc16(text.slice(0, -4)) !== text.slice(-4).toUpperCase()) throw new Error('QRIS CRC mismatch. Copy the static QRIS string again.');
  return text;
}

/** Static QRIS (tag 01 = 11) -> dynamic QRIS (tag 01 = 12) carrying `amount` rupiah in tag 54. */
function toDynamic(staticQris, amount) {
  const value = Math.round(Number(amount));
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid QRIS amount.');
  const fields = parseTlv(assertValid(staticQris)).filter(([tag]) => tag !== '63' && tag !== '54');
  const out = [];
  let placed = false;
  for (const [tag, v] of fields) {
    if (!placed && tag > '54') { out.push(['54', String(value)]); placed = true; }
    out.push([tag, tag === '01' ? '12' : v]);
  }
  if (!placed) out.push(['54', String(value)]);
  const body = out.map(([tag, v]) => tlv(tag, v)).join('') + '6304';
  return body + crc16(body);
}

module.exports = { crc16, parseTlv, assertValid, toDynamic };
