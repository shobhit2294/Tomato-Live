import { useState } from 'react';
import { Bot, Send, Wrench } from 'lucide-react';
import { api, ApiClientError, type ActorToken, type OpsSnapshot, type OrderView, type SupportAskResponse } from '../api';

interface SupportPanelProps {
  customers: ActorToken[];
  orders: OrderView[];
  selectedOrderId: string | null;
  snapshot: OpsSnapshot | null;
  onError: (msg: string) => void;
}

export function SupportPanel({
  customers,
  orders,
  selectedOrderId,
  snapshot,
  onError
}: SupportPanelProps) {
  const [question, setQuestion] = useState('Where is my order and why is it late?');
  const [orderId, setOrderId] = useState<string>('');
  const [response, setResponse] = useState<SupportAskResponse | null>(null);
  const [loading, setLoading] = useState(false);

  const effectiveOrderId = orderId || selectedOrderId || orders[0]?.id || '';
  const targetOrder = orders.find((o) => o.id === effectiveOrderId);
  const actorToken =
    (targetOrder && customers.find((c) => c.id === targetOrder.customer_id)?.token) ??
    customers[0]?.token ??
    '';

  const handleAsk = async (customPrompt?: string) => {
    if (!actorToken) {
      onError('Spawn Demo City first to authenticate support query.');
      return;
    }
    const q = customPrompt ?? question;
    if (!q.trim()) return;
    setLoading(true);
    try {
      const res = await api.askSupport(actorToken, effectiveOrderId || undefined, q);
      setResponse(res);
    } catch (err) {
      onError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="subcard">
        <div className="row">
          <strong>
            <Bot size={15} style={{ verticalAlign: 'middle', marginRight: 5 }} />
            Grounded AI Support (Tool-Calling)
          </strong>
          <span className="muted">Never invents status — reads real DB & geo state</span>
        </div>

        <select value={effectiveOrderId} onChange={(e) => setOrderId(e.target.value)}>
          <option value="">Select Order...</option>
          {orders.slice(0, 30).map((o) => (
            <option key={o.id} value={o.id}>
              {o.id} ({o.status})
            </option>
          ))}
        </select>

        <div className="row">
          <input
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Ask: Where is my order? Why is it late?"
            style={{ flex: 1 }}
          />
          <button className="primary" disabled={loading} onClick={() => handleAsk()}>
            <Send size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
            Ask
          </button>
        </div>

        <div className="row">
          <button onClick={() => handleAsk('Where is my order?')}>"Where is my order?"</button>
          <button onClick={() => handleAsk('Why is it late?')}>"Why is it late?"</button>
        </div>
      </div>

      {response && (
        <div className="subcard">
          <div className="row">
            <span className={`badge ${response.status ?? 'OFFLINE'}`}>
              Status: {response.status ?? 'UNKNOWN'}
            </span>
            <span className="mono">Delay Class: {response.delay_reason ?? 'N/A'}</span>
          </div>
          <p style={{ margin: 0, lineHeight: 1.5, fontSize: 13.5 }}>{response.answer}</p>
          <div className="muted" style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <Wrench size={12} /> Verified Tool Calls ({response.tool_calls.length})
          </div>
          <div className="code-box">{JSON.stringify(response.tool_calls, null, 2)}</div>
        </div>
      )}

      <div className="subcard">
        <strong>Ops Delay Classification Summary</strong>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          {Object.entries(snapshot?.delays.breakdown ?? {}).map(([reason, count]) => (
            <span key={reason} className="badge READY">
              {reason}: {count}
            </span>
          ))}
          {Object.keys(snapshot?.delays.breakdown ?? {}).length === 0 && (
            <span className="muted">No active orders in delay monitor.</span>
          )}
        </div>
      </div>
    </div>
  );
}
