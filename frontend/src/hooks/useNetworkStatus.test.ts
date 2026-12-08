import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  attendreReseau,
  estEnLigne,
  reinitialiserReseauPourTests,
  signalerEchecReseau,
  signalerReponse,
  useNetworkStatus,
} from './useNetworkStatus';
import { APRES_COUPURE, verifierApresCoupure } from '../utils/apresCoupure';
import { isNetworkError, issueIncertaine } from '../utils/errors';

const coupure = { code: 'ERR_NETWORK', message: 'Network Error' };

describe('lot 29-B : état du réseau', () => {
  afterEach(() => {
    reinitialiserReseauPourTests(true);
    vi.restoreAllMocks();
  });

  it('une requête sans réponse passe hors ligne, la réponse suivante ramène en ligne', () => {
    const { result } = renderHook(() => useNetworkStatus());
    expect(result.current.online).toBe(true);
    act(() => signalerEchecReseau());
    expect(result.current.online).toBe(false);
    act(() => signalerReponse());
    expect(result.current.online).toBe(true);
  });

  it('l’événement « offline » du navigateur suffit ; « online » ne suffit pas sans réponse du serveur', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    const { result } = renderHook(() => useNetworkStatus());
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    expect(result.current.online).toBe(false);
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/health', expect.objectContaining({ cache: 'no-store' }));
    expect(result.current.online).toBe(false);
    // Un portail Wi-Fi (HTML en 200) ne ramène pas « en ligne » ; notre serveur, si.
    fetchMock.mockResolvedValue(new Response('<html>Connectez-vous</html>', { status: 200 }));
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    expect(result.current.online).toBe(false);
    fetchMock.mockResolvedValue(new Response('{"status":"ok"}', { status: 200 }));
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    expect(result.current.online).toBe(true);
  });

  it('attendreReseau : résout dès le retour, ou false à l’expiration', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    signalerEchecReseau();
    const attente = attendreReseau(5000);
    signalerReponse();
    await expect(attente).resolves.toBe(true);
    signalerEchecReseau();
    await expect(attendreReseau(10)).resolves.toBe(false);
    expect(estEnLigne()).toBe(false);
  });

  it('isNetworkError : sans réponse oui, un refus du serveur non', () => {
    expect(isNetworkError(coupure)).toBe(true);
    expect(isNetworkError({ code: 'ECONNABORTED' })).toBe(true);
    expect(isNetworkError(new Error('Failed to fetch'))).toBe(true);
    expect(isNetworkError({ code: 'ERR_NETWORK', response: { status: 500 } })).toBe(false);
    expect(isNetworkError({ response: { status: 409 } })).toBe(false);
    expect(isNetworkError({ code: 'ERR_CANCELED', message: 'canceled' })).toBe(false);
    expect(isNetworkError(null)).toBe(false);
  });

  it('issueIncertaine : coupure ou passerelle (502, 503, 504), jamais un refus métier', () => {
    expect(issueIncertaine(coupure)).toBe(true);
    for (const status of [502, 503, 504]) expect(issueIncertaine({ response: { status } })).toBe(true);
    for (const status of [400, 409, 422, 500]) expect(issueIncertaine({ response: { status } })).toBe(false);
  });
});

describe('lot 29-B : vérifier après une coupure', () => {
  afterEach(() => {
    reinitialiserReseauPourTests(true);
    vi.restoreAllMocks();
  });

  it('fait, pas fait', async () => {
    APRES_COUPURE.delaiMs = 0;
    await expect(verifierApresCoupure(async () => ({ id: 3 }))).resolves.toEqual({ etat: 'fait', valeur: { id: 3 } });
    await expect(verifierApresCoupure(async () => null)).resolves.toEqual({ etat: 'pas_fait' });
  });

  it('une lecture coupée est retentée ; toujours coupée → inconnu, jamais « pas fait »', async () => {
    APRES_COUPURE.delaiMs = 0;
    const lire = vi.fn().mockRejectedValueOnce(coupure).mockResolvedValueOnce({ id: 4 });
    await expect(verifierApresCoupure(lire)).resolves.toEqual({ etat: 'fait', valeur: { id: 4 } });
    expect(lire).toHaveBeenCalledTimes(2);

    const toujours = vi.fn().mockRejectedValue(coupure);
    await expect(verifierApresCoupure(toujours)).resolves.toEqual({ etat: 'inconnu' });
    expect(toujours).toHaveBeenCalledTimes(APRES_COUPURE.essais);
  });

  it('un refus du serveur pendant la vérification remonte tel quel', async () => {
    APRES_COUPURE.delaiMs = 0;
    const refus = { response: { status: 403 } };
    await expect(verifierApresCoupure(async () => Promise.reject(refus))).rejects.toBe(refus);
  });

  it('hors ligne, la lecture attend le retour du réseau', async () => {
    APRES_COUPURE.delaiMs = 0;
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    signalerEchecReseau();
    const lire = vi.fn().mockResolvedValue({ id: 5 });
    const verdict = verifierApresCoupure(lire);
    await Promise.resolve();
    expect(lire).not.toHaveBeenCalled();
    signalerReponse();
    await expect(verdict).resolves.toEqual({ etat: 'fait', valeur: { id: 5 } });
  });
});
