import React, { useCallback, useEffect, useState } from 'react';
import { Landmark, RefreshCw, AlertTriangle } from 'lucide-react';
import { formatCurrency } from '../utils/formatters';
import { getCloudIdToken, onAuthChange } from '../services/cloud';

interface BankAccountBalance {
  id: string;
  bank: string;
  bankColor?: string;
  name: string;
  subtype: string;
  balance: number;
  currencyCode: string;
}

interface BankBalanceData {
  accounts: BankAccountBalance[];
  total: number;
  updatedAt: string | null;
  nextSyncAt: string | null;
  needsReconnect: boolean;
  updating: boolean;
}

const HIDDEN = '••••••';

function formatWhen(iso: string | null) {
  if (!iso) return null;
  const date = new Date(iso);
  const now = new Date();
  const time = date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === now.toDateString()) return `hoje às ${time}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return `ontem às ${time}`;
  return `${date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} às ${time}`;
}

async function callApi(method: 'GET' | 'POST', url: string) {
  const token = await getCloudIdToken();
  if (!token) return null;
  return fetch(url, { method, headers: { Authorization: `Bearer ${token}` } });
}

/**
 * Saldo real da conta no banco (Pluggy / Open Finance).
 * Só aparece se o servidor estiver configurado e o login estiver liberado no .env.
 */
export const BankBalanceCard: React.FC<{ hideBalance: boolean }> = ({ hideBalance }) => {
  const [hasUser, setHasUser] = useState(false);
  const [data, setData] = useState<BankBalanceData | null>(null);
  const [hidden, setHidden] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => onAuthChange((user) => setHasUser(Boolean(user))), []);

  const load = useCallback(async () => {
    try {
      const res = await callApi('GET', '/api/bank-balance');
      if (!res || res.status === 404 || res.status === 403) {
        setHidden(true);
        return;
      }
      if (!res.ok) throw new Error();
      setData(await res.json());
      setError(null);
      setHidden(false);
    } catch {
      setError('Não deu para buscar o saldo agora.');
      setHidden(false);
    }
  }, []);

  useEffect(() => {
    if (hasUser) load();
    else setHidden(true);
  }, [hasUser, load]);

  // Enquanto o banco está sincronizando, confere de novo a cada 20 segundos.
  useEffect(() => {
    if (!data?.updating) return;
    const timer = setTimeout(load, 20000);
    return () => clearTimeout(timer);
  }, [data, load]);

  const handleRefresh = async () => {
    setRefreshing(true);
    setMessage(null);
    try {
      const res = await callApi('POST', '/api/bank-balance/refresh');
      if (res?.status === 429) {
        const body = await res.json();
        setMessage(`Atualizado há pouco. Tente de novo em ${body.retryInMinutes} min.`);
      } else if (res?.ok) {
        setMessage('Pedindo os dados ao banco...');
        setData((d) => (d ? { ...d, updating: true } : d));
        setTimeout(load, 5000);
      } else {
        setMessage('Não deu para atualizar agora.');
      }
    } finally {
      setRefreshing(false);
    }
  };

  if (hidden) return null;

  const when = formatWhen(data?.updatedAt ?? null);
  const showList = data && data.accounts.length > 1;

  return (
    <section aria-label="Saldo no banco" className="bg-slate-900 rounded-3xl p-4 sm:p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-slate-400 text-sm">
          <Landmark size={16} aria-hidden="true" />
          <span>Saldo no banco</span>
        </div>
        <button
          type="button"
          onClick={handleRefresh}
          disabled={refreshing || data?.updating}
          className="inline-flex items-center gap-1.5 text-[13px] text-slate-400 hover:text-slate-200 disabled:opacity-50 cursor-pointer min-h-[32px] px-1"
        >
          <RefreshCw size={14} className={refreshing || data?.updating ? 'animate-spin' : ''} aria-hidden="true" />
          Atualizar
        </button>
      </div>

      {error && !data ? (
        <p className="mt-2 text-sm text-rose-400">{error}</p>
      ) : (
        data && (
          <>
            <p className="mt-1 text-3xl font-light tracking-tight tabular-nums text-slate-100">
              {hideBalance ? HIDDEN : formatCurrency(data.total)}
            </p>

            {showList && (
              <ul className="mt-3 space-y-1.5 text-[13px]">
                {data.accounts.map((acc) => (
                  <li key={acc.id} className="flex items-center gap-2">
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{ backgroundColor: acc.bankColor || '#9BA0A9' }}
                    />
                    <span className="flex-1 truncate text-slate-300">
                      {acc.bank} · {acc.name}
                    </span>
                    <span className="tabular-nums text-slate-100">
                      {hideBalance ? '•••' : formatCurrency(acc.balance)}
                    </span>
                  </li>
                ))}
              </ul>
            )}

            <p className="mt-2 text-xs text-slate-500">
              {data.updating ? 'Atualizando com o banco...' : when ? `Atualizado ${when}` : 'Ainda sem atualização'}
              {!showList && data.accounts[0] ? ` · ${data.accounts[0].bank}` : ''}
            </p>

            {data.needsReconnect && (
              <p className="mt-2 flex items-start gap-1.5 text-xs text-amber-300">
                <AlertTriangle size={14} className="shrink-0 mt-px" aria-hidden="true" />
                A conexão com o banco expirou. Reconecte pelo meu.pluggy.ai.
              </p>
            )}
          </>
        )
      )}

      {message && <p className="mt-2 text-xs text-slate-400">{message}</p>}
    </section>
  );
};
