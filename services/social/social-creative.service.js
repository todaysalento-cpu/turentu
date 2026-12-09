import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { pool } from '../../db/db.js';
import { cloudinary } from '../cloudinary.js';

const FORMATS = {
  square: { width: 1080, height: 1080 },
  portrait: { width: 1080, height: 1350 },
  story: { width: 1080, height: 1920 },
};

function xml(value = '') {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[char]);
}
function safeColor(value, fallback) {
  return /^#[0-9a-f]{6}$/i.test(String(value || '')) ? value : fallback;
}
function wrapText(value, maxChars, maxLines = 3) {
  const words = String(value || '').trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (next.length > maxChars && line) {
      lines.push(line);
      line = word;
      if (lines.length >= maxLines) break;
    } else line = next;
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) {
    lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, Math.max(1, maxChars - 1))}…`;
  }
  return lines;
}
function textLines(lines, x, y, fontSize, fill, weight = 700, lineHeight = 1.18) {
  return lines.map((line, index) =>
    `<text x="${x}" y="${y + index * fontSize * lineHeight}" fill="${fill}" font-family="Arial, sans-serif" font-size="${fontSize}" font-weight="${weight}">${xml(line)}</text>`
  ).join('');
}

function renderSvg(event, template, format) {
  const { width, height } = FORMATS[format];
  const background = safeColor(template?.background_color, '#191919');
  const accent = safeColor(template?.accent_color, '#ff3036');
  const foreground = safeColor(template?.text_color, '#ffffff');
  const titleSize = format === 'story' ? 82 : format === 'portrait' ? 76 : 72;
  const titleLines = wrapText(event.titolo, format === 'story' ? 19 : 23, 3);
  const city = event.citta || event.luogo_nome || 'Puglia';
  const date = new Intl.DateTimeFormat('it-IT', {
    day: '2-digit', month: 'long', year: 'numeric',
    timeZone: 'Europe/Rome',
  }).format(new Date(event.data_inizio));
  const titleY = format === 'story' ? 650 : format === 'portrait' ? 520 : 470;
  const titleSvg = textLines(titleLines, 88, titleY, titleSize, foreground, 800, 1.12);
  const dateY = titleY + titleLines.length * titleSize * 1.2 + 72;
  const venue = event.luogo_nome || city;
  const footerY = height - (format === 'story' ? 180 : 125);
  const category = String(event.categoria || 'EVENTI').toLocaleUpperCase('it-IT').slice(0, 38);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="100%" height="100%" fill="${background}"/>
    <circle cx="${width * 0.94}" cy="${height * 0.18}" r="${Math.min(width,height) * 0.34}" fill="${accent}" opacity="0.13"/>
    <path d="M0 ${height * 0.73} Q${width * 0.42} ${height * 0.62} ${width} ${height * 0.76} L${width} ${height} L0 ${height}Z" fill="${accent}" opacity="0.10"/>
    <rect x="88" y="92" width="116" height="12" rx="6" fill="${accent}"/>
    <text x="88" y="180" fill="${foreground}" font-family="Arial, sans-serif" font-size="66" font-weight="800">turentu.</text>
    <text x="88" y="285" fill="${accent}" font-family="Arial, sans-serif" font-size="29" font-weight="700" letter-spacing="5">${xml(category)}</text>
    ${titleSvg}
    <rect x="88" y="${dateY}" width="130" height="8" rx="4" fill="${accent}"/>
    <text x="88" y="${dateY + 68}" fill="${foreground}" font-family="Arial, sans-serif" font-size="42" font-weight="700">${xml(date)}</text>
    <text x="88" y="${dateY + 132}" fill="${foreground}" opacity="0.82" font-family="Arial, sans-serif" font-size="36">${xml(city)}</text>
    <text x="88" y="${dateY + 190}" fill="${foreground}" opacity="0.68" font-family="Arial, sans-serif" font-size="27">${xml(venue)}</text>
    <rect x="88" y="${footerY}" width="${width - 176}" height="3" fill="${foreground}" opacity="0.25"/>
    <text x="88" y="${footerY + 62}" fill="${foreground}" font-family="Arial, sans-serif" font-size="27" font-weight="700">SCOPRI SU TURENTU</text>
    <text x="${width - 88}" y="${footerY + 62}" text-anchor="end" fill="${accent}" font-family="Arial, sans-serif" font-size="25" font-weight="700">www.turentu.com</text>
  </svg>`;
}

function uploadBuffer(buffer, publicId) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream({
      folder: 'turentu_social/creative',
      public_id: publicId,
      resource_type: 'image',
      format: 'png',
      overwrite: false,
      unique_filename: false,
    }, (error, result) => {
      if (error) return reject(error);
      if (!result?.secure_url || !result?.public_id) {
        return reject(new Error('Cloudinary non ha restituito URL e public_id'));
      }
      resolve(result);
    });
    stream.on('error', reject);
    stream.end(buffer);
  });
}

export async function listSocialTemplates(db = pool) {
  const { rows } = await db.query(
    `SELECT id,template_key,name,category,enabled,background_color,accent_color,text_color,config
     FROM public.social_templates WHERE enabled=true ORDER BY id`
  );
  return rows;
}

export async function generateSocialCreative({ eventId, postId = null, format = 'portrait', templateKey, db = pool } = {}) {
  if (!FORMATS[format]) throw new Error('Formato non valido: square, portrait o story');
  const { rows: events } = await db.query(
    `SELECT id,titolo,categoria,descrizione,data_inizio,luogo_nome,citta,immagine_url
     FROM public.eventi
     WHERE id=$1 AND stato='approvato' AND data_inizio > now()
     LIMIT 1`,
    [eventId]
  );
  const event = events[0];
  if (!event) throw new Error('Evento non trovato, non approvato o già iniziato');

  const { rows: templates } = await db.query(
    `SELECT * FROM public.social_templates
     WHERE enabled=true AND template_key=$1 LIMIT 1`,
    [templateKey || 'event-general']
  );
  const template = templates[0];
  if (!template) throw new Error('Template non trovato o disabilitato');

  const { rows: existing } = await db.query(
    `SELECT id,event_id,format,width,height,mime_type,status,created_at,image_url,cloudinary_public_id
     FROM public.social_creative_assets
     WHERE event_id=$1 AND template_id=$2 AND format=$3
       AND status IN ('preview','approved') AND image_url IS NOT NULL
     ORDER BY created_at DESC LIMIT 1`,
    [event.id, template.id, format]
  );
  if (existing[0]) {
    if (postId != null) {
      await db.query(
        `UPDATE public.social_creative_assets
         SET post_id = $2
         WHERE id = $1 AND post_id IS NULL`,
        [existing[0].id, postId]
      );
    }
    return { ...existing[0], reused: true, preview_path: `/api/admin/social/creative/${existing[0].id}/preview` };
  }

  const { width, height } = FORMATS[format];
  const svg = renderSvg(event, template, format);
  const output = await sharp(Buffer.from(svg), { limitInputPixels: 3000000 })
    .png({ compressionLevel: 9 })
    .toBuffer();
  const sha256 = createHash('sha256').update(output).digest('hex');
  const publicId = `event-${event.id}-${template.template_key}-${format}-${sha256.slice(0, 16)}`;
  const uploaded = await uploadBuffer(output, publicId);

  try {
    const { rows } = await db.query(
      `INSERT INTO public.social_creative_assets
        (post_id,event_id,template_id,format,width,height,storage_path,image_url,cloudinary_public_id,sha256,mime_type,status,metadata)
       VALUES ($1,$2,$3,$4,$5,$6,NULL,$7,$8,$9,'image/png','preview',$10::jsonb)
       RETURNING id,event_id,post_id,format,width,height,mime_type,status,created_at,image_url,cloudinary_public_id`,
      [postId, event.id, template.id, format, width, height, uploaded.secure_url, uploaded.public_id, sha256,
        JSON.stringify({ template_key: template.template_key, generated_by: 'sharp', storage: 'cloudinary', source_cover_used: false })]
    );
    return { ...rows[0], reused: false, preview_path: `/api/admin/social/creative/${rows[0].id}/preview` };
  } catch (error) {
    if (error.code === '23505') {
      const { rows } = await db.query(
        `SELECT id,event_id,format,width,height,mime_type,status,created_at,image_url,cloudinary_public_id
         FROM public.social_creative_assets
         WHERE event_id=$1 AND template_id=$2 AND format=$3
           AND status IN ('preview','approved') AND image_url IS NOT NULL
         ORDER BY created_at DESC LIMIT 1`,
        [event.id, template.id, format]
      );
      if (rows[0]) return { ...rows[0], reused: true, preview_path: `/api/admin/social/creative/${rows[0].id}/preview` };
    }
    throw error;
  }
}

export async function getSocialCreativeAsset(assetId, db = pool) {
  const { rows } = await db.query(
    `SELECT id,image_url,cloudinary_public_id,mime_type,status
     FROM public.social_creative_assets WHERE id=$1 LIMIT 1`,
    [assetId]
  );
  return rows[0] || null;
}
