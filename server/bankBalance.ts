/**
 * Saldo do banco via Pluggy (Open Finance).
 *
 * Uso pessoal: a conta do banco é conectada uma vez pelo Meu Pluggy (meu.pluggy.ai)
 * e o ID dessa conexão (item) fica no .env. A chave da Pluggy nunca vai para o navegador.
 *
 * Variáveis de ambiente:
 *   PLUGGY_CLIENT_ID, PLUGGY_CLIENT_SECRET  credenciais da aplicação no dashboard da Pluggy
 *   PLUGGY_ITEM_ID                          ID da conexão do banco (pode ser mais de um, separados por vírgula)
 *   PLUGGY_ALLOWED_EMAILS                   e-mails que podem ver o saldo (separados por vírgula)
 */
import type { Express, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';

const PLUGGY_API = 'https://api.pluggy.ai';

function env(name: string) {
  return (process.env[name] || '').trim();
}

function listEnv(name: string) {
  return env(name)
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

function isConfigured() {
  return Boolean(
    env('PLUGGY_CLIENT_ID') &&
      env('PLUGGY_CLIENT_SECRET') &&
      listEnv('PLUGGY_ITEM_ID').length &&
      listEnv('PLUGGY_ALLOWED_EMAILS').length
  );
}

// ---- Login do usuário (Firebase) ----

let firebaseApiKey: string | null = null;
function getFirebaseApiKey() {
  if (firebaseApiKey === null) {
    try {
      const file = path.join(process.cwd(), 'firebase-applet-config.json');
      firebaseApiKey = JSON.parse(fs.readFileSync(file, 'utf8')).apiKey || '';
    } catch {
      firebaseApiKey = '';
    }
  }
  return firebaseApiKey;
}

// Guarda por alguns minutos os tokens já conferidos para não consultar o Google a cada chamada.
const verifiedTokens = new Map<string, { email: string; until: number }>();

/** Confere o token de login do Firebase direto com o Google e devolve o e-mail verificado. */
async function getVerifiedEmail(req: Request): Promise<string | null> {
  const header = req.headers.authorization || '';
  const idToken = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!idToken) return null;

  const cached = verifiedTokens.get(idToken);
  if (cached && cached.until > Date.now()) return cached.email;

  const apiKey = getFirebaseApiKey();
  if (!apiKey) return null;

  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken }),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { users?: { email?: string; emailVerified?: boolean }[] };
  const user = data.users?.[0];
  if (!user?.email || !user.emailVerified) return null;

  const email = user.email.toLowerCase();
  if (verifiedTokens.size > 200) verifiedTokens.clear();
  verifiedTokens.set(idToken, { email, until: Date.now() + 5 * 60 * 1000 });
  return email;
}

async function isAllowed(req: Request) {
  let email: string | null = null;
  try {
    email = await getVerifiedEmail(req);
  } catch (error) {
    // Sem resposta do Google: nega o acesso, mas não derruba o servidor.
    console.error('[bank-balance] falha ao conferir login', error);
  }
  if (!email) return false;
  return listEnv('PLUGGY_ALLOWED_EMAILS')
    .map((e) => e.toLowerCase())
    .includes(email);
}

// ---- Pluggy ----

let pluggyKey: { value: string; until: number } | null = null;

/** A chave da Pluggy vale 2 horas; renovamos um pouco antes. */
async function getPluggyKey() {
  if (pluggyKey && pluggyKey.until > Date.now()) return pluggyKey.value;
  const res = await fetch(`${PLUGGY_API}/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: env('PLUGGY_CLIENT_ID'), clientSecret: env('PLUGGY_CLIENT_SECRET') }),
  });
  if (!res.ok) throw new Error(`Pluggy auth falhou (${res.status})`);
  const data = (await res.json()) as { apiKey: string };
  pluggyKey = { value: data.apiKey, until: Date.now() + 100 * 60 * 1000 };
  return data.apiKey;
}

async function pluggy<T>(pathname: string, init: RequestInit = {}): Promise<T> {
  const key = await getPluggyKey();
  const res = await fetch(`${PLUGGY_API}${pathname}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', 'X-API-KEY': key, ...(init.headers || {}) },
  });
  if (res.status === 401 || res.status === 403) pluggyKey = null;
  if (!res.ok) throw new Error(`Pluggy ${pathname} falhou (${res.status})`);
  return (await res.json()) as T;
}

interface PluggyItem {
  id: string;
  status: string;
  executionStatus?: string;
  lastUpdatedAt?: string | null;
  nextAutoSyncAt?: string | null;
  connector?: { name?: string; imageUrl?: string; primaryColor?: string };
}

interface PluggyAccount {
  id: string;
  type: string; // BANK | CREDIT
  subtype: string; // CHECKING_ACCOUNT | SAVINGS_ACCOUNT | CREDIT_CARD
  name: string;
  marketingName?: string | null;
  balance: number;
  currencyCode: string;
}

export interface BankAccountBalance {
  id: string;
  bank: string;
  bankColor?: string;
  name: string;
  subtype: string;
  balance: number;
  currencyCode: string;
}

export interface BankBalanceResponse {
  accounts: BankAccountBalance[];
  total: number;
  updatedAt: string | null;
  nextSyncAt: string | null;
  needsReconnect: boolean;
  updating: boolean;
}

/** Conexões feitas pelo Meu Pluggy chegam com o conector "MeuPluggy", não com o banco. */
function isAggregator(connectorName: string) {
  return connectorName.replace(/\s/g, '').toLowerCase() === 'meupluggy';
}

/** Descobre o banco pelo nome da conta: "Nu Pagamentos S.A. - Instituição de Pagamento" vira Nubank. */
function bankInfoFromAccount(name: string): { name: string; color?: string } {
  const known: [RegExp, string, string][] = [
    [/^nu\b|nubank|nu pagamentos/i, 'Nubank', '#820AD1'],
    [/bradesco/i, 'Bradesco', '#CC092F'],
    [/picpay/i, 'PicPay', '#21C25E'],
    [/ita[uú]/i, 'Itaú', '#EC7000'],
    [/\binter\b/i, 'Inter', '#FF7A00'],
    [/caixa/i, 'Caixa', '#005CA9'],
    [/santander/i, 'Santander', '#EC0000'],
    [/banco do brasil|^bb\b/i, 'Banco do Brasil', '#FCFC30'],
    [/\bc6\b/i, 'C6 Bank', '#9BA0A9'],
    [/mercado pago/i, 'Mercado Pago', '#00B1EA'],
  ];
  for (const [re, label, color] of known) if (re.test(name)) return { name: label, color };
  return { name: name.split(' - ')[0].replace(/\s*S\.?A\.?$/i, '').trim() || 'Banco' };
}

let balanceCache:{ data: BankBalanceResponse; until: number } | null = null;

async function loadBalances(): Promise<BankBalanceResponse> {
  if (balanceCache && balanceCache.until > Date.now()) return balanceCache.data;

  const accounts: BankAccountBalance[] = [];
  let updatedAt: string | null = null;
  let nextSyncAt: string | null = null;
  let needsReconnect = false;
  let updating = false;

  for (const itemId of listEnv('PLUGGY_ITEM_ID')) {
    const item = await pluggy<PluggyItem>(`/items/${itemId}`);
    const bank = item.connector?.name || 'Banco';
    const viaMeuPluggy = isAggregator(bank);
    if (item.status === 'LOGIN_ERROR' || item.status === 'WAITING_USER_INPUT') needsReconnect = true;
    if (item.status === 'UPDATING') updating = true;
    if (item.lastUpdatedAt && (!updatedAt || item.lastUpdatedAt < updatedAt)) updatedAt = item.lastUpdatedAt;
    if (item.nextAutoSyncAt && (!nextSyncAt || item.nextAutoSyncAt < nextSyncAt)) nextSyncAt = item.nextAutoSyncAt;

    const list = await pluggy<{ results: PluggyAccount[] }>(`/accounts?itemId=${itemId}&type=BANK`);
    for (const acc of list.results || []) {
      accounts.push({
        id: acc.id,
        bank: viaMeuPluggy ? bankInfoFromAccount(acc.name).name : bank,
        bankColor: viaMeuPluggy
          ? bankInfoFromAccount(acc.name).color
          : item.connector?.primaryColor
            ? `#${item.connector.primaryColor.replace('#', '')}`
            : undefined,
        name: acc.marketingName || acc.name,
        subtype: acc.subtype,
        balance: acc.balance,
        currencyCode: acc.currencyCode,
      });
    }
  }

  const total = accounts.filter((a) => a.currencyCode === 'BRL').reduce((s, a) => s + a.balance, 0);
  const data = { accounts, total, updatedAt, nextSyncAt, needsReconnect, updating };
  // Se ainda está atualizando, consulta de novo logo; senão segura 5 minutos.
  balanceCache = { data, until: Date.now() + (updating ? 15 : 5 * 60) * 1000 };
  return data;
}

// Evita apertar "atualizar" sem parar: a Pluggy limita atualizações manuais.
let lastManualRefresh = 0;
const MANUAL_REFRESH_COOLDOWN = 10 * 60 * 1000;

function sendError(res: Response, error: unknown) {
  console.error('[bank-balance]', error);
  res.status(502).json({ error: 'Não foi possível falar com o banco agora.' });
}

export function registerBankBalanceRoutes(app: Express) {
  app.get('/api/bank-balance', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isConfigured()) return res.status(404).json({ error: 'not_configured' });
    if (!(await isAllowed(req))) return res.status(403).json({ error: 'forbidden' });
    try {
      res.json(await loadBalances());
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/bank-balance/refresh', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isConfigured()) return res.status(404).json({ error: 'not_configured' });
    if (!(await isAllowed(req))) return res.status(403).json({ error: 'forbidden' });

    const wait = lastManualRefresh + MANUAL_REFRESH_COOLDOWN - Date.now();
    if (wait > 0) {
      return res.status(429).json({ error: 'cooldown', retryInMinutes: Math.ceil(wait / 60000) });
    }
    try {
      lastManualRefresh = Date.now();
      for (const itemId of listEnv('PLUGGY_ITEM_ID')) {
        await pluggy(`/items/${itemId}`, { method: 'PATCH', body: JSON.stringify({}) });
      }
      balanceCache = null;
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });
}
