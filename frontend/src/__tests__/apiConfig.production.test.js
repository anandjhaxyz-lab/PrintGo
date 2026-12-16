import { describe, expect, it } from 'vitest';
import { getApiUrl, validateOriginConfig } from '../utils/apiConfig';

describe('production and staging API origin resolution', () => {
  it('uses an explicit VITE_API_URL ahead of host fallbacks', () => {
    expect(getApiUrl({
      envApiUrl: 'https://api.example.com/',
      locationObj: { hostname: 'printgo-frontend-production.onrender.com', protocol: 'https:', port: '', origin: 'https://printgo-frontend-production.onrender.com' }
    })).toBe('https://api.example.com');
  });

  it('routes the Production static frontend to the Production backend', () => {
    expect(getApiUrl({
      envApiUrl: '',
      locationObj: { hostname: 'printgo-frontend-production.onrender.com', protocol: 'https:', port: '', origin: 'https://printgo-frontend-production.onrender.com' }
    })).toBe('https://printgo-backend-production.onrender.com');
  });

  it.each([
    'printgo-admin-staging.onrender.com',
    'printgo-customer-staging.onrender.com',
  ])('routes %s to the Staging backend', (hostname) => {
    expect(getApiUrl({
      envApiUrl: '',
      locationObj: { hostname, protocol: 'https:', port: '', origin: `https://${hostname}` }
    })).toBe('https://printgo-backend-staging.onrender.com');
  });

  it('preserves the local Vite development proxy behaviour', () => {
    expect(getApiUrl({
      envApiUrl: '',
      locationObj: { hostname: 'localhost', protocol: 'http:', port: '5173', origin: 'http://localhost:5173' }
    })).toBe('http://localhost:5000');
  });

  it('does not guess an API origin for unknown production hosts', () => {
    expect(getApiUrl({
      envApiUrl: '',
      locationObj: { hostname: 'app.example.com', protocol: 'https:', port: '', origin: 'https://app.example.com' }
    })).toBe('');
  });

  it('reports the Production frontend as a split-origin HTTPS deployment', () => {
    expect(validateOriginConfig({
      envApiUrl: '',
      locationObj: { hostname: 'printgo-frontend-production.onrender.com', protocol: 'https:', port: '', origin: 'https://printgo-frontend-production.onrender.com' }
    })).toMatchObject({
      apiUrl: 'https://printgo-backend-production.onrender.com',
      isSplitOrigin: true,
      isHttpsFrontend: true,
      warnings: [],
    });
  });
});
