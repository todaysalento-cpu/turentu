
import {
    resolveEventSourceNavigation
} from './event-source-navigation.service.js';

import {
    queryEventAuthorization
} from './event-authorization-db.service.js';

// Le colonne utilizzabili sono definite esclusivamente qui.
// Non accettare mai identificatori SQL arbitrari.
const PERMISSION_COLUMNS = new Set([
    'discovery_abilitata',
    'estrazione_eventi_abilitata',
    'estrazione_immagini_abilitata'
]);

export function createDynamicSourceAuthorization({
    db,
    allowedHosts = [],
    timeoutMs = 2000,
    permission = 'discovery_abilitata'
} = {}) {

    if (
        !PERMISSION_COLUMNS.has(permission)
    ) {
        throw new Error('INVALID_SOURCE_PERMISSION');
    }

    if (
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 100 ||
        timeoutMs > 10000
    ) {
        throw new Error('INVALID_AUTHORIZATION_TIMEOUT');
    }

    const hosts = new Set(
        Array.from(allowedHosts)
            .filter(host => typeof host === 'string')
            .map(host => host.trim().toLowerCase())
            .filter(Boolean)
    );

    function result(status, extra = {}) {
        return {
            authorized: status === 'AUTHORIZED',
            status,
            sourceId: null,
            hostname: null,
            navigationUrl: null,
            ...extra
        };
    }

    return {

        async authorize(value) {

            const navigation = resolveEventSourceNavigation(
                value,
                { allowedHosts: hosts }
            );

            if (!navigation) {
                return result('URL_NOT_ALLOWED');
            }

            if (!db || typeof db.query !== 'function') {
                return result('DATABASE_UNAVAILABLE');
            }

            const hostname = navigation.hostname;

            try {

                const { rows } = await queryEventAuthorization(
                    db,
                    `SELECT
                        id::text AS id,
                        dominio,
                        ${permission} AS permission_enabled
                     FROM public.event_image_sources
                     WHERE dominio = $1
                     LIMIT 1`,
                    [hostname],
                    { timeoutMs }
                );

                const source = rows[0];

                if (!source) {
                    return result('SOURCE_NOT_REGISTERED', {
                        hostname
                    });
                }

                if (source.dominio !== hostname) {
                    return result('SOURCE_DOMAIN_MISMATCH', {
                        hostname
                    });
                }

                if (source.permission_enabled !== true) {
                    return result('SOURCE_DISABLED', {
                        hostname
                    });
                }

                if (
                    typeof source.id !== 'string' ||
                    !/^[1-9][0-9]*$/.test(source.id)
                ) {
                    return result('SOURCE_ID_INVALID', {
                        hostname
                    });
                }

                return result('AUTHORIZED', {
                    sourceId: source.id,
                    hostname,
                    navigationUrl: navigation.navigationUrl
                });

            } catch (error) {

                if (error?.code === 'DATABASE_TIMEOUT') {
                    return result('DATABASE_TIMEOUT', {
                        hostname
                    });
                }

                return result('DATABASE_UNAVAILABLE', {
                    hostname
                });

            }
        }
    };
}
