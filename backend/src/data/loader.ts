import { appendFile, open, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import {
  AnomalieCollecteSchema,
  AnomaliesCollecteListSchema,
  ConnecteurSchema,
  ConnecteursListSchema,
  DepartementsListSchema,
  EvenementsListSchema,
  ExecutionCollecteSchema,
  ExecutionsCollecteListSchema,
  RegistreSourcesSchema,
  type AnomalieCollecte,
  type Connecteur,
  type Departement,
  type EntreeRegistre,
  type Evenement,
  type ExecutionCollecte,
} from '../models/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = __dirname;
let dataDirActuel = DEFAULT_DATA_DIR;

/**
 * Q-006 (lot Qualité — Durcissement, 2026-08-22) : point d'injection réservé
 * aux tests. Redirige toutes les lectures/écritures de ce module
 * (`loadDataStore()`, `appendEvenement()`, `appendExecution()`,
 * `upsertAnomalie()`, `updateConnecteur()`) vers `dir` au lieu des vrais
 * fichiers `src/data/*.json`/`*.jsonl` — un test qui écrit réellement sur disque
 * (`ajoutConnecteur.test.ts`, `idempotence.test.ts`) pointe ainsi vers un
 * répertoire temporaire jetable plutôt que la production : un kill mi-test
 * (plafond `device_bash` documenté ailleurs) ne laisse alors plus aucune
 * trace dans les fichiers réels (incident du 2026-08-21/22 sur
 * `connecteurs.json`/`anomalies.json`/`executions.json`/`events/19.json` —
 * fichiers depuis passés en JSON Lines pour les deux journaux —
 * cf. `claude/etat-connecteurs.md`, section "Lot Qualité"). `dir === null`
 * restaure le répertoire réel par défaut. Ne jamais appeler depuis du code
 * applicatif — uniquement depuis des tests.
 */
export function definirRepertoireDonnees(dir: string | null): void {
  dataDirActuel = dir ?? DEFAULT_DATA_DIR;
  resetDataStoreCache();
}

function obtenirRepertoireDonnees(): string {
  return dataDirActuel;
}

function obtenirRepertoireEvenements(): string {
  return path.join(obtenirRepertoireDonnees(), 'events');
}

export interface DataStore {
  departements: Departement[];
  departementsByCode: Map<string, Departement>;
  connecteurs: Connecteur[];
  /** departement_code -> événements triés par date_debut croissante */
  evenementsByDepartement: Map<string, Evenement[]>;
  /** Ensemble des codes de département jamais couverts par au moins un connecteur. */
  departementsCouverts: Set<string>;
  /** Date de dernière mise à jour globale du jeu de données (FR-012). */
  derniereMiseAJour: string;
  /** Exécutions de collecte, append-only (data-model.md, "Entité Exécution de collecte"). */
  executions: ExecutionCollecte[];
  /** Anomalies de collecte, en attente ou résolues (data-model.md, "Entité Anomalie de collecte"). */
  anomalies: AnomalieCollecte[];
  /** Registre des sources, une entrée par département (contracts/registre-sources.schema.md, FR-017/FR-018). */
  registreSources: EntreeRegistre[];
}

let cachedStore: DataStore | null = null;

async function loadJson<T>(filePath: string, fallback: T): Promise<unknown> {
  try {
    const raw = await readFile(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return fallback;
    }
    throw err;
  }
}

/**
 * Journaux de collecte au format JSON Lines (un objet JSON compact par
 * ligne, cf. https://jsonlines.org) plutôt qu'un tableau JSON indenté :
 * - écriture par simple ajout en fin de fichier (`appendFile`), sans
 *   relire ni réécrire tout le fichier ;
 * - un processus tué en pleine écriture ne peut abîmer que la dernière
 *   ligne, jamais le fichier entier (cf. `loadJsonLines`) ;
 * - fusion git automatique entre plusieurs machines via
 *   `merge=union` (`.gitattributes` à la racine du dépôt).
 */
const FICHIER_EXECUTIONS = 'executions.jsonl';
const FICHIER_ANOMALIES = 'anomalies.jsonl';

/**
 * Lit un fichier JSON Lines et retourne la liste des objets, dans l'ordre
 * du fichier. Fichier absent = liste vide. Les lignes vides sont ignorées.
 * Une DERNIÈRE ligne illisible et non terminée par un saut de ligne est
 * ignorée avec un avertissement (écriture interrompue, ex. timeout dur
 * d'une campagne) ; toute autre ligne illisible lève une erreur explicite
 * avec son numéro, pour ne jamais masquer une vraie corruption.
 */
async function loadJsonLines(filePath: string): Promise<unknown[]> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf-8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
  const lignes = raw.split('\n');
  const termineParSautDeLigne = raw.endsWith('\n');
  const resultat: unknown[] = [];
  for (let i = 0; i < lignes.length; i++) {
    const ligne = lignes[i].trim();
    if (ligne === '') continue;
    try {
      resultat.push(JSON.parse(ligne));
    } catch (err: unknown) {
      const estDerniereLigneTronquee = i === lignes.length - 1 && !termineParSautDeLigne;
      if (estDerniereLigneTronquee) {
        console.warn(`loadJsonLines: dernière ligne tronquée ignorée dans ${filePath} (ligne ${i + 1})`);
        continue;
      }
      throw new Error(`loadJsonLines: ligne ${i + 1} illisible dans ${filePath}: ${(err as Error).message}`);
    }
  }
  return resultat;
}

/**
 * Ajoute un objet en fin de fichier JSON Lines. Si le fichier ne se
 * termine pas par un saut de ligne, la dernière écriture a été
 * interrompue : ce fragment illisible (déjà ignoré par `loadJsonLines`)
 * est retiré avant l'ajout, pour ne jamais le coller à la nouvelle ligne
 * ni le laisser devenir une ligne corrompue au milieu du fichier.
 */
async function appendJsonLine(filePath: string, data: unknown): Promise<void> {
  let termineParSautDeLigne = true;
  try {
    const fichier = await open(filePath, 'r');
    try {
      const { size } = await fichier.stat();
      if (size > 0) {
        const tampon = Buffer.alloc(1);
        await fichier.read(tampon, 0, 1, size - 1);
        termineParSautDeLigne = tampon[0] === 0x0a;
      }
    } finally {
      await fichier.close();
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (!termineParSautDeLigne) {
    const contenu = await readFile(filePath, 'utf-8');
    const finDerniereLigneComplete = contenu.lastIndexOf('\n') + 1;
    console.warn(`appendJsonLine: fragment de ligne tronquée retiré en fin de ${filePath}`);
    await writeFile(filePath, contenu.slice(0, finDerniereLigneComplete), 'utf-8');
  }
  await appendFile(filePath, `${JSON.stringify(data)}\n`, 'utf-8');
}

/**
 * Les anomalies changent de statut (`en_attente` -> `confirmee`/`rejetee`,
 * FR-009) : chaque changement est AJOUTÉ comme une nouvelle ligne portant
 * le même `id` (historique conservé, append-only). À la lecture, la
 * dernière version de chaque `id` l'emporte, à la position de sa première
 * apparition (ordre stable).
 */
function derniereVersionParId(lignes: unknown[]): unknown[] {
  const parId = new Map<string, unknown>();
  const sansId: unknown[] = [];
  for (const ligne of lignes) {
    const id = (ligne as { id?: unknown } | null)?.id;
    if (typeof id === 'string') {
      parId.set(id, ligne);
    } else {
      sansId.push(ligne);
    }
  }
  return [...parId.values(), ...sansId];
}

async function loadYaml<T>(filePath: string, fallback: T): Promise<unknown> {
  try {
    const raw = await readFile(filePath, 'utf-8');
    return yaml.load(raw);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return fallback;
    }
    throw err;
  }
}

/**
 * Charge en mémoire departements.json, connecteurs.json et un fichier
 * d'événements par département (events/<code>.json). Cf. research.md §3 :
 * pas de base de données, chargement mémoire suffisant au volume actuel.
 */
export async function loadDataStore(forceReload = false): Promise<DataStore> {
  if (cachedStore && !forceReload) {
    return cachedStore;
  }

  const departementsRaw = await loadJson(path.join(obtenirRepertoireDonnees(), 'departements.json'), []);
  const departements = DepartementsListSchema.parse(departementsRaw);

  const connecteursRaw = await loadJson(path.join(obtenirRepertoireDonnees(), 'connecteurs.json'), []);
  const connecteurs = ConnecteursListSchema.parse(connecteursRaw);

  const executionsRaw = await loadJsonLines(path.join(obtenirRepertoireDonnees(), FICHIER_EXECUTIONS));
  const executions = ExecutionsCollecteListSchema.parse(executionsRaw);

  const anomaliesRaw = await loadJsonLines(path.join(obtenirRepertoireDonnees(), FICHIER_ANOMALIES));
  const anomalies = AnomaliesCollecteListSchema.parse(derniereVersionParId(anomaliesRaw));

  const registreSourcesRaw = await loadYaml(path.join(obtenirRepertoireDonnees(), 'registre-sources.yaml'), []);
  const registreSources = RegistreSourcesSchema.parse(registreSourcesRaw);

  const departementsCouverts = new Set<string>();
  for (const c of connecteurs) {
    for (const code of c.departements_couverts) {
      departementsCouverts.add(code);
    }
  }

  const evenementsByDepartement = new Map<string, Evenement[]>();
  let latestDerniereCollecte: string | null = null;

  let eventFiles: string[] = [];
  try {
    eventFiles = (await readdir(obtenirRepertoireEvenements())).filter((f) => f.endsWith('.json'));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  for (const file of eventFiles) {
    const raw = await loadJson(path.join(obtenirRepertoireEvenements(), file), []);
    const parsed = EvenementsListSchema.parse(raw);
    parsed.sort((a, b) => a.date_debut.localeCompare(b.date_debut));
    for (const evt of parsed) {
      const list = evenementsByDepartement.get(evt.departement_code) ?? [];
      list.push(evt);
      evenementsByDepartement.set(evt.departement_code, list);
      if (!latestDerniereCollecte || evt.date_saisie > latestDerniereCollecte) {
        latestDerniereCollecte = evt.date_saisie;
      }
    }
  }
  for (const list of evenementsByDepartement.values()) {
    list.sort((a, b) => a.date_debut.localeCompare(b.date_debut));
  }

  for (const c of connecteurs) {
    if (c.derniere_collecte && (!latestDerniereCollecte || c.derniere_collecte > latestDerniereCollecte)) {
      latestDerniereCollecte = c.derniere_collecte;
    }
  }

  cachedStore = {
    departements,
    departementsByCode: new Map(departements.map((d) => [d.code, d])),
    connecteurs,
    evenementsByDepartement,
    departementsCouverts,
    derniereMiseAJour: latestDerniereCollecte ?? new Date(0).toISOString(),
    executions,
    anomalies,
    registreSources,
  };

  return cachedStore;
}

/** Réinitialise le cache mémoire (utile pour les tests). */
export function resetDataStoreCache(): void {
  cachedStore = null;
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf-8');
}

/**
 * Ajoute un événement à `events/<departement_code>.json` (append-only,
 * Principe 2 — un événement n'est jamais modifié après écriture) et
 * invalide le cache mémoire : le prochain `loadDataStore()` recharge
 * l'ensemble du jeu de données depuis le disque plutôt que de risquer une
 * divergence entre le cache et le fichier (tri, `derniereMiseAJour`, etc.).
 */
export async function appendEvenement(evenement: Evenement): Promise<void> {
  const filePath = path.join(obtenirRepertoireEvenements(), `${evenement.departement_code}.json`);
  const raw = await loadJson(filePath, []);
  const existing = EvenementsListSchema.parse(raw);
  existing.push(evenement);
  await writeJson(filePath, existing);
  resetDataStoreCache();
}

/**
 * Ajoute une exécution de collecte en fin de `executions.jsonl` —
 * append-only, jamais modifiée après écriture (data-model.md, "Entité
 * Exécution de collecte"). Validée avant écriture.
 */
export async function appendExecution(execution: ExecutionCollecte): Promise<void> {
  const filePath = path.join(obtenirRepertoireDonnees(), FICHIER_EXECUTIONS);
  await appendJsonLine(filePath, ExecutionCollecteSchema.parse(execution));
  resetDataStoreCache();
}

/**
 * Enregistre une anomalie de collecte dans `anomalies.jsonl`. Une anomalie
 * transite de `en_attente` vers `confirmee`/`rejetee` (FR-009) : la
 * nouvelle version est ajoutée en fin de fichier (même `id`), et
 * `loadDataStore()` ne retient que la dernière version de chaque `id`
 * (cf. `derniereVersionParId`). Validée avant écriture.
 */
export async function upsertAnomalie(anomalie: AnomalieCollecte): Promise<void> {
  const filePath = path.join(obtenirRepertoireDonnees(), FICHIER_ANOMALIES);
  await appendJsonLine(filePath, AnomalieCollecteSchema.parse(anomalie));
  resetDataStoreCache();
}

/**
 * Met à jour un connecteur existant dans `connecteurs.json` (ex.
 * `derniere_collecte` à l'issue d'un run réussi — data-model.md, "Entité
 * Exécution de collecte"). Ne crée jamais de nouveau connecteur : la
 * liste des connecteurs est gérée hors de ce helper (`connecteurs.json`
 * édité manuellement).
 */
export async function updateConnecteur(
  connecteurId: string,
  updates: Partial<Omit<Connecteur, 'id'>>,
): Promise<void> {
  const filePath = path.join(obtenirRepertoireDonnees(), 'connecteurs.json');
  const raw = await loadJson(filePath, []);
  const existing = ConnecteursListSchema.parse(raw);
  const idx = existing.findIndex((c) => c.id === connecteurId);
  if (idx === -1) {
    throw new Error(`updateConnecteur: connecteur inconnu "${connecteurId}"`);
  }
  existing[idx] = ConnecteurSchema.parse({ ...existing[idx], ...updates, id: existing[idx].id });
  await writeJson(filePath, existing);
  resetDataStoreCache();
}
