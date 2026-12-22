import { open, type CountryResponse, type Reader } from 'maxmind';
import { UNKNOWN_COUNTRY } from '@neonfall/core/net';
import { errorFields, log } from '../log';

export interface CountryLookup {
  of(ip: string): string;
}

/** Used when no database is present, which is every environment but production. */
export const NO_COUNTRIES: CountryLookup = { of: () => UNKNOWN_COUNTRY };

/**
 * Resolves an address to an ISO country code. The address is looked up and dropped: only
 * the two letter code is ever kept, and a missing database is not an error.
 */
export async function loadCountries(path: string | undefined): Promise<CountryLookup> {
  if (!path) return NO_COUNTRIES;

  let reader: Reader<CountryResponse>;
  try {
    reader = await open<CountryResponse>(path);
  } catch (error) {
    log.warn('countryDatabaseUnavailable', { path, ...errorFields(error) });
    return NO_COUNTRIES;
  }

  return {
    of(ip) {
      try {
        const found = reader.get(ip);
        const code = found?.country?.iso_code ?? found?.registered_country?.iso_code;
        return code && /^[A-Z]{2}$/.test(code) ? code : UNKNOWN_COUNTRY;
      } catch {
        return UNKNOWN_COUNTRY;
      }
    },
  };
}
