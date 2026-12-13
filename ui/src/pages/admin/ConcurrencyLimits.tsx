import React, { useState, useEffect } from 'react';
import { DndContext, closestCenter, KeyboardSensor, PointerSensor, useSensor, useSensors } from '@dnd-kit/core';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

interface ConcurrencyConfig {
  priorityQueue: string[];
  excludedAgents: string[];
  sysadminPreemption: boolean;
  lastModifiedBy?: string;
  lastModifiedAt?: string;
}

interface ConcurrencyStatus {
  activeByAgent: Record<string, number>;
  sysadminActive: boolean;
  config: ConcurrencyConfig;
}

const DraggableAgent = ({ id, name }: { id: string; name: string }) => {
  const { attributes, listeners, setNodeRef, transform, transition } = useSortable({ id });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      className="p-3 bg-white border border-gray-300 rounded cursor-move hover:bg-gray-50 flex justify-between items-center"
    >
      <span>
        {name} {name === 'cto' || name === 'sysadmin' ? '🔒' : ''}
      </span>
      <span className="text-xs text-gray-500">↕️ Drag</span>
    </div>
  );
};

export default function ConcurrencyLimitsPage() {
  const [config, setConfig] = useState<ConcurrencyConfig | null>(null);
  const [status, setStatus] = useState<ConcurrencyStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [localQueue, setLocalQueue] = useState<string[]>([]);

  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  useEffect(() => {
    fetchConfig();
    fetchStatus();
    const interval = setInterval(fetchStatus, 5000);
    return () => clearInterval(interval);
  }, []);

  const fetchConfig = async () => {
    try {
      const res = await fetch('/api/companies/3fed493c-bd7b-487c-99f8-0bd5e2908faf/concurrency/config');
      const data = await res.json();
      setConfig(data);
      setLocalQueue(data.priorityQueue);
    } catch (err) {
      console.error('Erro ao carregar config:', err);
    } finally {
      setLoading(false);
    }
  };

  const fetchStatus = async () => {
    try {
      const res = await fetch('/api/companies/3fed493c-bd7b-487c-99f8-0bd5e2908faf/concurrency/status');
      const data = await res.json();
      setStatus(data);
    } catch (err) {
      console.error('Erro ao carregar status:', err);
    }
  };

  const handleSave = async () => {
    if (!config) return;
    setSaving(true);
    try {
      const res = await fetch('/api/companies/3fed493c-bd7b-487c-99f8-0bd5e2908faf/concurrency/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...config,
          priorityQueue: localQueue,
        }),
      });
      if (res.ok) {
        await fetchConfig();
        alert('✅ Configuração salva com sucesso');
      } else {
        alert('❌ Erro ao salvar');
      }
    } catch (err) {
      alert('❌ Erro: ' + String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDragEnd = (event: any) => {
    const { active, over } = event;
    if (over && active.id !== over.id) {
      const oldIndex = localQueue.indexOf(active.id);
      const newIndex = localQueue.indexOf(over.id);
      setLocalQueue(arrayMove(localQueue, oldIndex, newIndex));
    }
  };

  if (loading) return <div className="p-8">Carregando...</div>;

  return (
    <div className="p-8 max-w-4xl mx-auto">
      <h1 className="text-3xl font-bold mb-6">⚙️ Configuração de Concorrência</h1>

      {/* STATUS */}
      {status && (
        <div className="bg-blue-50 p-4 rounded mb-8 border border-blue-200">
          <h2 className="font-bold mb-2">📊 Status Atual</h2>
          <div className="text-sm space-y-1">
            <p>Tasks rodando: {Object.values(status.activeByAgent).reduce((a, b) => a + b, 0)}</p>
            <p>SysAdmin ativo: {status.sysadminActive ? '🔴 Sim' : '🟢 Não'}</p>
            <p>Configurado por: {status.config.lastModifiedBy || '-'}</p>
          </div>
        </div>
      )}

      {/* PREEMPTION */}
      <div className="mb-8 p-4 bg-red-50 border border-red-200 rounded">
        <label className="flex items-center space-x-2">
          <input
            type="checkbox"
            checked={config?.sysadminPreemption ?? false}
            onChange={(e) => setConfig(c => c ? { ...c, sysadminPreemption: e.target.checked } : c)}
            className="w-4 h-4"
          />
          <span>🚨 SysAdmin Preemption (para todos quando SysAdmin roda)</span>
        </label>
      </div>

      {/* PRIORIDADES */}
      <div className="mb-8">
        <h2 className="text-xl font-bold mb-4">🔢 Prioridades (Drag & Drop para reordenar)</h2>
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={localQueue} strategy={verticalListSortingStrategy}>
            <div className="space-y-2">
              {localQueue.map((agent, idx) => (
                <div key={agent} className="flex items-center space-x-2">
                  <span className="font-bold w-6">{idx + 1}.</span>
                  <DraggableAgent id={agent} name={agent} />
                  {status?.activeByAgent[agent] ? (
                    <span className="text-xs bg-green-100 px-2 py-1 rounded">
                      {status.activeByAgent[agent]} ativo
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          </SortableContext>
        </DndContext>
      </div>

      {/* BOTÕES */}
      <div className="flex space-x-2">
        <button
          onClick={handleSave}
          disabled={saving}
          className="px-4 py-2 bg-blue-500 text-white rounded hover:bg-blue-600 disabled:opacity-50"
        >
          {saving ? '💾 Salvando...' : '💾 Salvar Configuração'}
        </button>
        <button
          onClick={() => setLocalQueue(config?.priorityQueue ?? [])}
          className="px-4 py-2 bg-gray-500 text-white rounded hover:bg-gray-600"
        >
          ↩️ Descartar
        </button>
      </div>

      {/* FOOTER */}
      <div className="mt-8 text-xs text-gray-500 border-t pt-4">
        <p>🔒 = Excluído do limite global (CTO, SysAdmin)</p>
        <p>Regra: 1 task por agente máximo</p>
        <p>Última mudança: {config?.lastModifiedAt ? new Date(config.lastModifiedAt).toLocaleString('pt-BR') : '-'}</p>
      </div>
    </div>
  );
}
