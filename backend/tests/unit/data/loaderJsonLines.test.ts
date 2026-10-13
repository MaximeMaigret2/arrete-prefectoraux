import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendExecution,
  definirRepertoireDonnees,
  loadDataStore,
  upsertAnomalie,
} from '../../../src/data/loader.js';
import type { AnomalieCollecte, ExecutionCollecte } from '../../../src/models/index.js';

/**
 * Journaux de collecte en JSON Lines (`executions.jsonl`, `anomalies.jsonl`) :
 * ajout en fin de fichier, tolérance à une dernière ligne tronquée, et
 * « dernière version gagne » pour les anomalies dont le statut évolue.
 * Tout se passe dans un répertoire temporaire (jamais les vrais fichiers).
 */

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'loader-jsonl-'));
  await writeFile(path.join(dir, 'departements.json'), '[]\n', 'utf-8');
  await writeFile(path.join(dir, 'connecteurs.json'), '[]\n', 'utf-8');
  definirRepertoireDonnees(dir);
});

afterEach(async () => {
  definirRepertoireDonnees(null);
  await rm(dir, { recursive: true, force: true });
});

function execution(id: string): ExecutionCollecte {
  return {
    id,
    connecteur_id: 'prefecture-test',
    date_execution: '2026-10-13T07:00:00.000Z',
    declenchement: 'manuel',
    statut: 'succes',
    nombre_evenements_publies: 0,
    nombre_anomalies: 0,
    nombre_candidats_non_resolus: 0,
    message_erreur: null,
  };
}

function anomalie(statut: 'en_attente' | 'rejetee'): AnomalieCollecte {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    connecteur_id: 'prefecture-test',
    execution_id: '22222222-2222-4222-8222-222222222222',
    type_anomalie: 'echec_lecture_source',
    champs_extraits: {},
    source_brute: {
      type: 'page_web',
      url: 'https://example.org/raa',
      contenu_brut_reference: 'https://example.org/raa',
      date_collecte: '2026-10-13T07:00:00.000Z',
    },
    departement_code: '2A',
    raison: 'test',
    statut,
    date_creation: '2026-10-13T07:00:00.000Z',
    date_resolution: statut === 'en_attente' ? null : '2026-10-13T08:00:00.000Z',
    evenement_resultant_id: null,
  } as AnomalieCollecte;
}

describe('loader — journaux JSON Lines', () => {
  it('fichiers absents = listes vides', async () => {
    const store = await loadDataStore(true);
    expect(store.executions).toEqual([]);
    expect(store.anomalies).toEqual([]);
  });

  it('appendExecution ajoute une ligne compacte par exécution, sans réécrire les précédentes', async () => {
    await appendExecution(execution('33333333-3333-4333-8333-333333333333'));
    await appendExecution(execution('44444444-4444-4444-8444-444444444444'));

    const contenu = await readFile(path.join(dir, 'executions.jsonl'), 'utf-8');
    const lignes = contenu.split('\n');
    expect(lignes).toHaveLength(3); // 2 lignes + chaîne vide après le dernier \n
    expect(lignes[2]).toBe('');
    expect(JSON.parse(lignes[0]).id).toBe('33333333-3333-4333-8333-333333333333');

    const store = await loadDataStore(true);
    expect(store.executions.map((e) => e.id)).toEqual([
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444',
    ]);
  });

  it('upsertAnomalie ajoute la nouvelle version ; la dernière version de chaque id gagne à la lecture', async () => {
    await upsertAnomalie(anomalie('en_attente'));
    await upsertAnomalie(anomalie('rejetee'));

    const contenu = await readFile(path.join(dir, 'anomalies.jsonl'), 'utf-8');
    expect(contenu.trim().split('\n')).toHaveLength(2); // historique conservé

    const store = await loadDataStore(true);
    expect(store.anomalies).toHaveLength(1);
    expect(store.anomalies[0].statut).toBe('rejetee');
  });

  it('une dernière ligne tronquée (écriture interrompue) est ignorée, et l’ajout suivant repart sur une ligne propre', async () => {
    const complete = JSON.stringify(execution('33333333-3333-4333-8333-333333333333'));
    await writeFile(path.join(dir, 'executions.jsonl'), `${complete}\n{"id":"4444`, 'utf-8');

    let store = await loadDataStore(true);
    expect(store.executions).toHaveLength(1);

    await appendExecution(execution('55555555-5555-4555-8555-555555555555'));
    store = await loadDataStore(true);
    expect(store.executions.map((e) => e.id)).toEqual([
      '33333333-3333-4333-8333-333333333333',
      '55555555-5555-4555-8555-555555555555',
    ]);
  });

  it('une ligne illisible au milieu du fichier lève une erreur explicite (corruption jamais masquée)', async () => {
    const complete = JSON.stringify(execution('33333333-3333-4333-8333-333333333333'));
    await writeFile(path.join(dir, 'executions.jsonl'), `{pas du json\n${complete}\n`, 'utf-8');

    await expect(loadDataStore(true)).rejects.toThrow(/ligne 1 illisible/);
  });
});
