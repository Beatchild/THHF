/**
 * Workers-compatible stand-in for the parts of `firebase-admin` this blog uses.
 *
 * The official Admin SDK depends on gRPC and other Node-only modules that do not
 * run on Cloudflare Workers, so Firestore and Cloud Storage are reached here
 * through their REST APIs with a service-account token signed by Web Crypto.
 *
 * The exported shapes (`adminDb`, `adminStorage`, `FieldValue`, snapshots with
 * `.docs`, `.empty`, `.exists`, `.data()`, timestamps with `.toDate()`) match
 * the firebase-admin calls used across the app, so call sites stay unchanged.
 *
 * Required env vars: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL,
 * FIREBASE_PRIVATE_KEY and, for uploads, FIREBASE_STORAGE_BUCKET
 * (NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET is still accepted as a fallback).
 */

type FirestoreValue = Record<string, any>;
type FirestoreDocument = { name: string; fields?: Record<string, FirestoreValue> };

const SCOPES = [
  'https://www.googleapis.com/auth/datastore',
  'https://www.googleapis.com/auth/devstorage.read_write',
].join(' ');

/* ------------------------------------------------------------------ config */

function readEnv(name: string): string | undefined {
  const value = typeof process !== 'undefined' ? process.env?.[name] : undefined;
  return value && value.length > 0 ? value : undefined;
}

function normalizePrivateKey(raw: string): string {
  let key = raw.trim();
  if (key.startsWith('"') && key.endsWith('"')) key = key.slice(1, -1);
  return key.replace(/\\n/g, '\n');
}

function getConfig() {
  const projectId = readEnv('FIREBASE_PROJECT_ID');
  const clientEmail = readEnv('FIREBASE_CLIENT_EMAIL');
  const privateKey = readEnv('FIREBASE_PRIVATE_KEY');
  if (!projectId || !clientEmail || !privateKey) {
    throw new Error(
      'Firebase is not configured: set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY.',
    );
  }
  return { projectId, clientEmail, privateKey: normalizePrivateKey(privateKey) };
}

/* ------------------------------------------------------------- auth token */

function base64UrlFromBytes(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlFromString(text: string): string {
  return base64UrlFromBytes(new TextEncoder().encode(text));
}

function pemToDer(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/, '')
    .replace(/-----END [^-]+-----/, '')
    .replace(/\s+/g, '');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

let cachedToken: { value: string; expiresAt: number } | null = null;
let pendingToken: Promise<string> | null = null;

async function fetchAccessToken(): Promise<string> {
  const { clientEmail, privateKey } = getConfig();
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlFromString(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64UrlFromString(
    JSON.stringify({
      iss: clientEmail,
      scope: SCOPES,
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    }),
  );
  const unsigned = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(privateKey),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const assertion = `${unsigned}.${base64UrlFromBytes(new Uint8Array(signature))}`;

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  if (!response.ok) {
    throw new Error(`Google token request failed (${response.status}): ${await response.text()}`);
  }
  const data = (await response.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: data.access_token, expiresAt: Date.now() + (data.expires_in - 120) * 1000 };
  return data.access_token;
}

async function getAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.value;
  if (!pendingToken) {
    pendingToken = fetchAccessToken().finally(() => {
      pendingToken = null;
    });
  }
  return pendingToken;
}

async function googleFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const token = await getAccessToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return fetch(url, { ...init, headers });
}

/* --------------------------------------------------------- value mapping */

export class Timestamp {
  constructor(
    readonly seconds: number,
    readonly nanoseconds: number,
  ) {}

  static fromDate(date: Date): Timestamp {
    const ms = date.getTime();
    return new Timestamp(Math.floor(ms / 1000), (ms % 1000) * 1e6);
  }

  static fromRfc3339(value: string): Timestamp {
    const match = /\.(\d+)Z$/.exec(value);
    const seconds = Math.floor(Date.parse(value.replace(/\.\d+Z$/, 'Z')) / 1000);
    const nanoseconds = match ? Number(match[1].padEnd(9, '0').slice(0, 9)) : 0;
    return new Timestamp(seconds, nanoseconds);
  }

  toDate(): Date {
    return new Date(this.toMillis());
  }

  toMillis(): number {
    return this.seconds * 1000 + Math.floor(this.nanoseconds / 1e6);
  }

  toJSON(): string {
    return this.toDate().toISOString();
  }
}

class FieldValueSentinel {
  constructor(
    readonly kind: 'serverTimestamp' | 'increment',
    readonly amount = 0,
  ) {}
}

export const FieldValue = {
  serverTimestamp: () => new FieldValueSentinel('serverTimestamp'),
  increment: (amount: number) => new FieldValueSentinel('increment', amount),
};

function encodeValue(value: unknown): FirestoreValue {
  if (value === null) return { nullValue: null };
  if (value instanceof Timestamp) return { timestampValue: value.toDate().toISOString() };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.filter((v) => v !== undefined).map(encodeValue) } };
  }
  if (typeof value === 'object') {
    return { mapValue: { fields: encodeFields(value as Record<string, unknown>) } };
  }
  throw new Error(`Unsupported Firestore value: ${String(value)}`);
}

function encodeFields(data: Record<string, unknown>): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value instanceof FieldValueSentinel) continue;
    fields[key] = encodeValue(value);
  }
  return fields;
}

function decodeValue(value: FirestoreValue): any {
  if ('nullValue' in value) return null;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('timestampValue' in value) return Timestamp.fromRfc3339(value.timestampValue);
  if ('stringValue' in value) return value.stringValue;
  if ('bytesValue' in value) return value.bytesValue;
  if ('referenceValue' in value) return value.referenceValue;
  if ('geoPointValue' in value) return value.geoPointValue;
  if ('arrayValue' in value) return (value.arrayValue.values ?? []).map(decodeValue);
  if ('mapValue' in value) return decodeFields(value.mapValue.fields ?? {});
  return undefined;
}

function decodeFields(fields: Record<string, FirestoreValue>): Record<string, any> {
  const data: Record<string, any> = {};
  for (const [key, value] of Object.entries(fields)) data[key] = decodeValue(value);
  return data;
}

function quoteFieldPath(path: string): string {
  return /^[A-Za-z_][A-Za-z_0-9]*$/.test(path) ? path : '`' + path.replace(/[`\\]/g, '\\$&') + '`';
}

function fieldTransforms(data: Record<string, unknown>) {
  const transforms: Record<string, unknown>[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (!(value instanceof FieldValueSentinel)) continue;
    const fieldPath = quoteFieldPath(key);
    if (value.kind === 'serverTimestamp') {
      transforms.push({ fieldPath, setToServerValue: 'REQUEST_TIME' });
    } else {
      transforms.push({ fieldPath, increment: encodeValue(value.amount) });
    }
  }
  return transforms;
}

/* ------------------------------------------------------------- Firestore */

function databasePath() {
  return `projects/${getConfig().projectId}/databases/(default)`;
}

function apiBase() {
  return `https://firestore.googleapis.com/v1/${databasePath()}/documents`;
}

function autoId(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

async function commit(writes: unknown[]) {
  const response = await googleFetch(`${apiBase()}:commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes }),
  });
  if (!response.ok) {
    throw new Error(`Firestore write failed (${response.status}): ${await response.text()}`);
  }
}

class DocumentSnapshot {
  constructor(
    readonly id: string,
    private readonly fields: Record<string, FirestoreValue> | null,
  ) {}

  get exists(): boolean {
    return this.fields !== null;
  }

  data(): Record<string, any> | undefined {
    return this.fields ? decodeFields(this.fields) : undefined;
  }
}

class QuerySnapshot {
  constructor(readonly docs: DocumentSnapshot[]) {}

  get empty(): boolean {
    return this.docs.length === 0;
  }

  get size(): number {
    return this.docs.length;
  }

  forEach(callback: (doc: DocumentSnapshot) => void) {
    this.docs.forEach(callback);
  }
}

function idFromName(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1);
}

class DocumentReference {
  constructor(
    readonly collectionId: string,
    readonly id: string,
  ) {}

  private get name() {
    return `${databasePath()}/documents/${this.collectionId}/${encodeURIComponent(this.id)}`;
  }

  async get(): Promise<DocumentSnapshot> {
    const response = await googleFetch(`${apiBase()}/${this.collectionId}/${encodeURIComponent(this.id)}`);
    if (response.status === 404) return new DocumentSnapshot(this.id, null);
    if (!response.ok) {
      throw new Error(`Firestore read failed (${response.status}): ${await response.text()}`);
    }
    const doc = (await response.json()) as FirestoreDocument;
    return new DocumentSnapshot(this.id, doc.fields ?? {});
  }

  async set(data: Record<string, unknown>, mustNotExist = false) {
    const transforms = fieldTransforms(data);
    await commit([
      {
        update: { name: this.name, fields: encodeFields(data) },
        ...(transforms.length ? { updateTransforms: transforms } : {}),
        ...(mustNotExist ? { currentDocument: { exists: false } } : {}),
      },
    ]);
  }

  async update(data: Record<string, unknown>) {
    const fields = encodeFields(data);
    const transforms = fieldTransforms(data);
    const maskPaths = Object.keys(data)
      .filter((key) => data[key] !== undefined && !(data[key] instanceof FieldValueSentinel))
      .map(quoteFieldPath);

    if (maskPaths.length === 0) {
      await commit([
        {
          transform: { document: this.name, fieldTransforms: transforms },
          currentDocument: { exists: true },
        },
      ]);
      return;
    }

    await commit([
      {
        update: { name: this.name, fields },
        updateMask: { fieldPaths: maskPaths },
        ...(transforms.length ? { updateTransforms: transforms } : {}),
        currentDocument: { exists: true },
      },
    ]);
  }

  async delete() {
    const response = await googleFetch(`${apiBase()}/${this.collectionId}/${encodeURIComponent(this.id)}`, {
      method: 'DELETE',
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(`Firestore delete failed (${response.status}): ${await response.text()}`);
    }
  }
}

const OPERATORS: Record<string, string> = {
  '==': 'EQUAL',
  '!=': 'NOT_EQUAL',
  '<': 'LESS_THAN',
  '<=': 'LESS_THAN_OR_EQUAL',
  '>': 'GREATER_THAN',
  '>=': 'GREATER_THAN_OR_EQUAL',
  'array-contains': 'ARRAY_CONTAINS',
  'array-contains-any': 'ARRAY_CONTAINS_ANY',
  in: 'IN',
  'not-in': 'NOT_IN',
};

type Filter = { field: string; op: string; value: unknown };
type Order = { field: string; direction: 'asc' | 'desc' };

class Query {
  constructor(
    readonly collectionId: string,
    private readonly filters: Filter[] = [],
    private readonly orders: Order[] = [],
    private readonly max?: number,
  ) {}

  where(field: string, op: string, value: unknown): Query {
    if (!OPERATORS[op]) throw new Error(`Unsupported Firestore operator: ${op}`);
    return new Query(this.collectionId, [...this.filters, { field, op, value }], this.orders, this.max);
  }

  orderBy(field: string, direction: 'asc' | 'desc' = 'asc'): Query {
    return new Query(this.collectionId, this.filters, [...this.orders, { field, direction }], this.max);
  }

  limit(count: number): Query {
    return new Query(this.collectionId, this.filters, this.orders, count);
  }

  async get(): Promise<QuerySnapshot> {
    const fieldFilters = this.filters.map((f) => ({
      fieldFilter: {
        field: { fieldPath: quoteFieldPath(f.field) },
        op: OPERATORS[f.op],
        value: encodeValue(f.value),
      },
    }));
    const structuredQuery: Record<string, unknown> = { from: [{ collectionId: this.collectionId }] };
    if (fieldFilters.length === 1) structuredQuery.where = fieldFilters[0];
    if (fieldFilters.length > 1) {
      structuredQuery.where = { compositeFilter: { op: 'AND', filters: fieldFilters } };
    }
    if (this.orders.length) {
      structuredQuery.orderBy = this.orders.map((o) => ({
        field: { fieldPath: quoteFieldPath(o.field) },
        direction: o.direction === 'desc' ? 'DESCENDING' : 'ASCENDING',
      }));
    }
    if (this.max !== undefined) structuredQuery.limit = this.max;

    const response = await googleFetch(`${apiBase()}:runQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ structuredQuery }),
    });
    if (!response.ok) {
      throw new Error(`Firestore query failed (${response.status}): ${await response.text()}`);
    }
    const rows = (await response.json()) as { document?: FirestoreDocument }[];
    return new QuerySnapshot(
      rows
        .filter((row) => row.document)
        .map((row) => new DocumentSnapshot(idFromName(row.document!.name), row.document!.fields ?? {})),
    );
  }
}

class CollectionReference extends Query {
  doc(id: string = autoId()): DocumentReference {
    return new DocumentReference(this.collectionId, id);
  }

  async add(data: Record<string, unknown>): Promise<DocumentReference> {
    const ref = this.doc();
    await ref.set(data, true);
    return ref;
  }
}

export const adminDb = {
  collection: (collectionId: string) => new CollectionReference(collectionId),
};

/* ---------------------------------------------------------- Cloud Storage */

type SaveOptions = {
  metadata?: { contentType?: string; metadata?: Record<string, string> };
};

function storageFile(bucketName: string, path: string) {
  return {
    name: path,
    async save(data: ArrayBuffer | Uint8Array, options: SaveOptions = {}) {
      const boundary = `thhf-${autoId()}`;
      const contentType = options.metadata?.contentType || 'application/octet-stream';
      const metadata = JSON.stringify({
        name: path,
        contentType,
        metadata: options.metadata?.metadata ?? {},
      });
      const body = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`,
        `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`,
        data instanceof Uint8Array ? data : new Uint8Array(data),
        `\r\n--${boundary}--`,
      ]);
      const response = await googleFetch(
        `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucketName)}/o?uploadType=multipart`,
        {
          method: 'POST',
          headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
          body,
        },
      );
      if (!response.ok) {
        throw new Error(`Storage upload failed (${response.status}): ${await response.text()}`);
      }
    },
  };
}

export const adminStorage = {
  bucket: (name: string) => ({
    name,
    file: (path: string) => storageFile(name, path),
  }),
};

export function getStorageBucketName(): string | undefined {
  return readEnv('FIREBASE_STORAGE_BUCKET') ?? readEnv('NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET');
}
