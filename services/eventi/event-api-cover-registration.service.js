
import { isIP } from 'node:net';
import {
    hostCopertinaAutorizzato
} from './event-image-official.service.js';

const MAX_IMAGES = 12;

function safeUrl(value) {
    if (
        typeof value !== 'string' ||
        value.length > 2048 ||
        !URL.canParse(value)
    ) return null;

    const url = new URL(value);

    if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.port ||
        isIP(url.hostname.replace(/^\[|\]$/g, '')) ||
        !url.hostname.includes('.') ||
        url.hostname.endsWith('.local')
    ) return null;

    url.hash = '';

    return url;
}

export async function registerApiCoverCandidates(
    db,
    {
        eventoId,
        titolo,
        paginaUrl,
        imageCandidates = [],
        provenance = 'API'
    } = {}
) {
    const result = {
        ricevute: 0,
        inserite: 0,
        nonAutorizzate: 0,
        nonInserite: 0,
        nonValide: 0
    };

    if (
        !/^[1-9]\d{0,18}$/.test(String(eventoId)) ||
        typeof titolo !== 'string' ||
        !titolo.trim() ||
        !Array.isArray(imageCandidates)
    ) return result;

    const pagina = safeUrl(paginaUrl);

    if (!pagina) return result;

    const dominio = pagina.hostname;

    const immagini = [
        ...new Set(imageCandidates.slice(0, MAX_IMAGES))
    ];

    result.ricevute = immagini.length;

    for (const raw of immagini) {
        const immagine = safeUrl(raw);

        if (!immagine) {
            result.nonValide++;
            continue;
        }

        // Non estendere automaticamente le autorizzazioni
        // della fonte a CDN o domini esterni.
        if (
            !hostCopertinaAutorizzato(
                immagine.href,
                pagina.href,
                dominio
            )
        ) {
            result.nonAutorizzate++;
            continue;
        }

        const { rowCount } = await db.query(`
            INSERT INTO public.event_image_candidates (
                evento_id,
                source_id,
                titolo_immagine,
                pagina_url,
                immagine_originale_url,
                confidenza,
                stato,
                diritti_verificati,
                note
            )
            SELECT
                e.id,
                s.id,
                $2,
                $3,
                $4,
                70,
                'pending',
                FALSE,
                '${provenance === 'SPECIFIC' ? 'ESTRAZIONE_HTML' : 'ESTRAZIONE_API'}'
            FROM public.eventi e
            CROSS JOIN public.event_image_sources s
            WHERE e.id = $1
              AND e.stato IN ('in_attesa','approvato')
              AND COALESCE(
                  e.data_fine,e.data_inizio
              ) > NOW()
              AND NULLIF(
                  TRIM(e.immagine_url),''
              ) IS NULL
              AND s.dominio = $5
              AND s.estrazione_immagini_abilitata IS TRUE
              AND NULLIF(
                  TRIM(s.condizioni_utilizzo),''
              ) IS NOT NULL
            ON CONFLICT (
                evento_id,
                immagine_originale_url
            ) DO NOTHING
        `, [
            String(eventoId),
            titolo.trim().slice(0, 180),
            pagina.href,
            immagine.href,
            dominio
        ]);

        if (rowCount) {
            result.inserite++;
        } else {
            result.nonInserite++;
        }
    }

    return result;
}
