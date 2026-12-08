import React, { useState, useEffect } from 'react';
import {
  GitMerge,
  X,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  ArrowRight,
  ShieldCheck,
  Info,
} from 'lucide-react';
import type { GrupoProduto } from '../types/index.ts';
import { getAuthHeaders } from '../utils/apiUtils.ts';
import { useToast } from '../context/ToastContext.tsx';

interface UnificarGruposModalProps {
  isOpen: boolean;
  grupos: GrupoProduto[];
  initialGrupoOrigemId?: number | null;
  onClose: () => void;
  onUnified: () => void;
}

type AcaoSubgrupo = 'mover_subgrupo' | 'mapear_para_existente' | 'sem_subgrupo';

interface SubgrupoMappingState {
  acao: AcaoSubgrupo;
  subgrupo_destino_id: string;
}

function makeUnifyIdempotencyKey(): string {
  return `UNIF-GRP-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const UnificarGruposModal: React.FC<UnificarGruposModalProps> = ({
  isOpen,
  grupos,
  initialGrupoOrigemId = null,
  onClose,
  onUnified,
}) => {
  const { toast } = useToast();

  const [grupoOrigemId, setGrupoOrigemId] = useState<string>(
    initialGrupoOrigemId ? String(initialGrupoOrigemId) : ''
  );
  const [grupoDestinoId, setGrupoDestinoId] = useState<string>('');
  const [preview, setPreview] = useState<any | null>(null);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [mappings, setMappings] = useState<Record<number, SubgrupoMappingState>>({});
  const [step, setStep] = useState<'config' | 'confirm' | 'done'>('config');
  const [idempotencyKey, setIdempotencyKey] = useState<string>('');
  const [isExecuting, setIsExecuting] = useState(false);
  const [resultSummary, setResultSummary] = useState<any | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setGrupoOrigemId(initialGrupoOrigemId ? String(initialGrupoOrigemId) : '');
      setGrupoDestinoId('');
      setPreview(null);
      setMappings({});
      setStep('config');
      setResultSummary(null);
      setErrorMsg(null);
    }
  }, [isOpen, initialGrupoOrigemId]);

  useEffect(() => {
    const loadPreview = async () => {
      if (!isOpen || !grupoOrigemId || !grupoDestinoId || grupoOrigemId === grupoDestinoId) {
        setPreview(null);
        setMappings({});
        return;
      }
      try {
        setIsLoadingPreview(true);
        setErrorMsg(null);
        const qs = new URLSearchParams({
          grupo_origem_id: grupoOrigemId,
          grupo_destino_id: grupoDestinoId,
        });
        const res = await fetch(`/api/grupos-produtos/preview-unificacao?${qs.toString()}`, {
          headers: getAuthHeaders(),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || 'Erro ao analisar unificação de grupos.');
        }

        setPreview(data);

        // Inicializa decisões explícitas para cada subgrupo da origem:
        // Se NÃO houver conflito, sugere mover_subgrupo (editável pelo usuário).
        // Se HOUVER conflito, exige seleção explícita do usuário (NUNCA mescla automaticamente!).
        const nextMappings: Record<number, SubgrupoMappingState> = {};
        for (const sg of Array.isArray(data.subgrupos_origem) ? data.subgrupos_origem : []) {
          if (sg.permite_mover_direto) {
            nextMappings[sg.id] = { acao: 'mover_subgrupo', subgrupo_destino_id: '' };
          } else {
            nextMappings[sg.id] = { acao: 'mapear_para_existente', subgrupo_destino_id: '' };
          }
        }
        setMappings(nextMappings);
      } catch (err: any) {
        setErrorMsg(err.message || 'Falha ao carregar diagnóstico de unificação.');
        setPreview(null);
      } finally {
        setIsLoadingPreview(false);
      }
    };

    loadPreview();
  }, [isOpen, grupoOrigemId, grupoDestinoId]);

  if (!isOpen) return null;

  const handleUpdateMapping = (sgId: number, partial: Partial<SubgrupoMappingState>) => {
    setMappings((prev) => ({
      ...prev,
      [sgId]: {
        ...(prev[sgId] || { acao: 'sem_subgrupo', subgrupo_destino_id: '' }),
        ...partial,
      },
    }));
  };

  const handleAvancarParaResumo = () => {
    setErrorMsg(null);
    if (!preview) {
      setErrorMsg('Selecione os grupos de origem e destino para analisar os vínculos.');
      return;
    }
    if (!preview.permissoes?.autorizado) {
      setErrorMsg(
        `Operação bloqueada: seu usuário não possui permissão na(s) área(s) [${(
          preview.permissoes?.areas_sem_permissao || []
        ).join(', ')}] afetada(s) pela unificação.`
      );
      return;
    }

    for (const sg of preview.subgrupos_origem || []) {
      const m = mappings[sg.id];
      if (!m) {
        setErrorMsg(`Defina o destino do subgrupo "${sg.nome}".`);
        return;
      }
      if (m.acao === 'mover_subgrupo' && sg.tem_conflito) {
        setErrorMsg(
          `O subgrupo "${sg.nome}" possui conflito no destino. Escolha um subgrupo existente de destino ou "Sem Subgrupo".`
        );
        return;
      }
      if (m.acao === 'mapear_para_existente' && !m.subgrupo_destino_id) {
        setErrorMsg(
          `Selecione explicitamente qual subgrupo do grupo de destino receberá os produtos do subgrupo "${sg.nome}".`
        );
        return;
      }
    }

    setIdempotencyKey(makeUnifyIdempotencyKey());
    setStep('confirm');
  };

  const handleExecutarUnificacao = async () => {
    if (!preview || isExecuting) return;
    try {
      setIsExecuting(true);
      setErrorMsg(null);

      const mapeamentoPayload = (preview.subgrupos_origem || []).map((sg: any) => {
        const m = mappings[sg.id];
        return {
          subgrupo_origem_id: sg.id,
          acao: m.acao,
          subgrupo_destino_id:
            m.acao === 'mapear_para_existente' && m.subgrupo_destino_id ? Number(m.subgrupo_destino_id) : null,
        };
      });

      const res = await fetch('/api/grupos-produtos/unificar', {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          grupo_origem_id: Number(grupoOrigemId),
          grupo_destino_id: Number(grupoDestinoId),
          mapeamento_subgrupos: mapeamentoPayload,
          confirmado: true,
          idempotency_key: idempotencyKey,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Erro ao executar unificação de grupos.');
      }

      toast.success(data.message || 'Unificação de grupos concluída com sucesso.');
      setResultSummary(data);
      setStep('done');
      onUnified();
    } catch (err: any) {
      setErrorMsg(err.message || 'Falha ao executar unificação.');
      setStep('config');
    } finally {
      setIsExecuting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[65] flex items-center justify-center p-3 sm:p-4 bg-slate-900/70 backdrop-blur-xs">
      <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between border-b border-slate-800 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-teal-500/20 border border-teal-400/30 flex items-center justify-center text-teal-400">
              <GitMerge className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white">
                Unificação Controlada de Grupos Duplicados
              </h2>
              <p className="text-xs text-slate-300">
                Transfere vínculos de produtos e subgrupos sem exclusão automática do grupo de origem
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isExecuting}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Corpo */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5 text-xs">
          {errorMsg && (
            <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-lg flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {step === 'config' && (
            <>
              {/* Passos 1 e 2: Seleção de Origem e Destino */}
              <div className="grid grid-cols-1 md:grid-cols-11 gap-3 items-end p-4 rounded-xl border border-slate-200 bg-slate-50">
                <div className="md:col-span-5">
                  <label className="block font-semibold text-slate-700 mb-1">
                    01. Grupo de origem (duplicado a esvaziar) *
                  </label>
                  <select
                    value={grupoOrigemId}
                    onChange={(e) => setGrupoOrigemId(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-xs font-medium text-slate-900 focus:border-teal-600"
                  >
                    <option value="">Selecione o grupo de origem...</option>
                    {grupos.map((g) => (
                      <option key={g.id} value={String(g.id)} disabled={String(g.id) === grupoDestinoId}>
                        {g.codigo ? `${g.codigo} — ` : ''}{g.nome} ({g.total_produtos_global ?? g.total_produtos ?? 0} prod. / {g.total_subgrupos ?? 0} subg.)
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-1 flex justify-center pb-2 text-slate-400">
                  <ArrowRight className="w-5 h-5" />
                </div>

                <div className="md:col-span-5">
                  <label className="block font-semibold text-slate-700 mb-1">
                    02. Grupo de destino (oficial que permanecerá ativo) *
                  </label>
                  <select
                    value={grupoDestinoId}
                    onChange={(e) => setGrupoDestinoId(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-xs font-medium text-slate-900 focus:border-teal-600"
                  >
                    <option value="">Selecione o grupo de destino...</option>
                    {grupos.map((g) => (
                      <option key={g.id} value={String(g.id)} disabled={String(g.id) === grupoOrigemId}>
                        {g.codigo ? `${g.codigo} — ` : ''}{g.nome}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {isLoadingPreview && (
                <div className="py-10 text-center text-slate-500 flex items-center justify-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin text-teal-700" />
                  <span>Analisando produtos, áreas operacionais, subgrupos e possíveis conflitos...</span>
                </div>
              )}

              {preview && !isLoadingPreview && (
                <div className="space-y-5">
                  {/* Passo 3: Produtos vinculados por área */}
                  <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                    <div className="px-4 py-2.5 bg-slate-100 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-slate-800">
                        03. Produtos vinculados ao grupo de origem em todas as áreas operacionais
                      </span>
                      <span className="font-semibold text-teal-800 tabular-nums">
                        Total global: {preview.resumo_origem.total_produtos} produto(s)
                      </span>
                    </div>
                    <table className="w-full text-left text-xs tabular-nums">
                      <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                        <tr>
                          <th className="py-2 px-4">Área Operacional</th>
                          <th className="py-2 px-4 text-right">Ativos</th>
                          <th className="py-2 px-4 text-right">Inativos</th>
                          <th className="py-2 px-4 text-right">Sem Subgrupo</th>
                          <th className="py-2 px-4 text-right">Com Subgrupo</th>
                          <th className="py-2 px-4 text-right">Total</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {(preview.resumo_origem.produtos_por_area || []).map((pa: any) => (
                          <tr key={pa.area_sigla}>
                            <td className="py-2 px-4 font-semibold text-slate-800">
                              {pa.area_sigla} — {pa.area_nome}
                            </td>
                            <td className="py-2 px-4 text-right text-emerald-700 font-medium">{pa.ativos}</td>
                            <td className="py-2 px-4 text-right text-slate-500">{pa.inativos}</td>
                            <td className="py-2 px-4 text-right text-slate-700">{pa.sem_subgrupo}</td>
                            <td className="py-2 px-4 text-right text-slate-700">{pa.com_subgrupo}</td>
                            <td className="py-2 px-4 text-right font-bold text-slate-900">
                              {pa.total_ativos_inativos}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Passos 4, 5 e 6: Subgrupos vinculados, identificação de conflitos e decisão explícita */}
                  <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                    <div className="px-4 py-2.5 bg-slate-100 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-slate-800">
                        04–06. Subgrupos vinculados, diagnóstico de conflitos e definição explícita de destino
                      </span>
                      <span className="text-slate-600 tabular-nums">
                        {preview.subgrupos_origem.length} subgrupo(s) ·{' '}
                        {preview.resumo_origem.total_conflitos_subgrupos} conflito(s)
                      </span>
                    </div>

                    {preview.subgrupos_origem.length === 0 ? (
                      <div className="p-4 text-slate-500">
                        O grupo de origem não possui subgrupos vinculados. Os produtos sem subgrupo serão movidos
                        diretamente para o grupo de destino como "Sem Subgrupo".
                      </div>
                    ) : (
                      <div className="divide-y divide-slate-200">
                        {preview.subgrupos_origem.map((sg: any) => {
                          const currentMap = mappings[sg.id] || {
                            acao: sg.permite_mover_direto ? 'mover_subgrupo' : 'mapear_para_existente',
                            subgrupo_destino_id: '',
                          };

                          return (
                            <div key={sg.id} className="p-4 space-y-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div>
                                  <span className="font-mono font-semibold text-slate-600 mr-2">
                                    {sg.codigo || `SGRP-${sg.id}`}
                                  </span>
                                  <span className="font-bold text-slate-900">{sg.nome}</span>
                                  <span className="text-slate-500 ml-2 tabular-nums">
                                    · {sg.total_produtos} produto(s) vinculado(s)
                                    {sg.areas_afetadas?.length > 0 ? ` (${sg.areas_afetadas.join(', ')})` : ''}
                                  </span>
                                </div>

                                {sg.tem_conflito ? (
                                  <span className="text-amber-800 font-semibold flex items-center gap-1">
                                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                                    <span>
                                      Conflito no destino (
                                      {sg.conflito_nome_com
                                        ? `mesmo nome: ${sg.conflito_nome_com.nome}`
                                        : `mesmo código: ${sg.conflito_codigo_com?.codigo}`}
                                      )
                                    </span>
                                  </span>
                                ) : (
                                  <span className="text-emerald-700 font-medium">Sem conflito no destino</span>
                                )}
                              </div>

                              <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-center">
                                <div className="md:col-span-6">
                                  <label className="block text-[11px] font-medium text-slate-600 mb-1">
                                    Ação para este subgrupo:
                                  </label>
                                  <select
                                    value={currentMap.acao}
                                    onChange={(e) =>
                                      handleUpdateMapping(sg.id, {
                                        acao: e.target.value as AcaoSubgrupo,
                                        subgrupo_destino_id: '',
                                      })
                                    }
                                    className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-900 focus:border-teal-600"
                                  >
                                    {sg.permite_mover_direto && (
                                      <option value="mover_subgrupo">
                                        Mover subgrupo e seus produtos para o grupo de destino
                                      </option>
                                    )}
                                    {preview.subgrupos_destino.length > 0 && (
                                      <option value="mapear_para_existente">
                                        Reclassificar produtos para um subgrupo já existente no destino
                                      </option>
                                    )}
                                    <option value="sem_subgrupo">
                                      Mover produtos para o grupo de destino como "Sem Subgrupo"
                                    </option>
                                  </select>
                                </div>

                                {currentMap.acao === 'mapear_para_existente' && (
                                  <div className="md:col-span-6">
                                    <label className="block text-[11px] font-medium text-slate-600 mb-1">
                                      Subgrupo existente no grupo de destino * (seleção obrigatória):
                                    </label>
                                    <select
                                      value={currentMap.subgrupo_destino_id}
                                      onChange={(e) =>
                                        handleUpdateMapping(sg.id, { subgrupo_destino_id: e.target.value })
                                      }
                                      className="w-full px-2.5 py-1.5 bg-white border border-teal-400 rounded-lg text-xs font-medium text-slate-900 focus:border-teal-600"
                                    >
                                      <option value="">Selecione o subgrupo de destino...</option>
                                      {preview.subgrupos_destino.map((destSg: any) => (
                                        <option key={destSg.id} value={String(destSg.id)}>
                                          {destSg.codigo ? `${destSg.codigo} — ` : ''}{destSg.nome}
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Avisos importantes */}
                  <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 text-slate-700 space-y-1.5">
                    <div className="flex items-start gap-2">
                      <Info className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
                      <p>{preview.avisos?.preservacao_grupo_origem}</p>
                    </div>
                    <div className="flex items-start gap-2">
                      <Info className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
                      <p>{preview.avisos?.impacto_relatorios_bi}</p>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}

          {/* Passos 7 e 8: Resumo e Confirmação Explícita */}
          {step === 'confirm' && preview && (
            <div className="space-y-4">
              <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 space-y-2.5">
                <div className="flex items-center gap-2 font-bold text-slate-900 text-sm">
                  <ShieldCheck className="w-5 h-5 text-teal-700" />
                  <span>07–08. Resumo Final Antes da Execução da Unificação</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-slate-200">
                  <div>
                    <span className="text-slate-500">Grupo de origem (permanecerá vazio):</span>
                    <p className="font-bold text-slate-900">
                      {preview.grupo_origem.codigo} — {preview.grupo_origem.nome}
                    </p>
                  </div>
                  <div>
                    <span className="text-slate-500">Grupo de destino (receberá os vínculos):</span>
                    <p className="font-bold text-teal-800">
                      {preview.grupo_destino.codigo} — {preview.grupo_destino.nome}
                    </p>
                  </div>
                  <div className="tabular-nums">
                    <span className="text-slate-500">Total de produtos a transferir:</span>
                    <p className="font-bold text-slate-900">{preview.resumo_origem.total_produtos} produto(s)</p>
                  </div>
                  <div>
                    <span className="text-slate-500">Áreas operacionais afetadas:</span>
                    <p className="font-bold text-slate-900">
                      {preview.resumo_origem.areas_afetadas?.length > 0
                        ? preview.resumo_origem.areas_afetadas.join(', ')
                        : 'Nenhum produto vinculado no momento'}
                    </p>
                  </div>
                </div>
              </div>

              <div className="p-3.5 rounded-lg bg-teal-50/80 border border-teal-200 text-teal-950 flex items-start gap-2.5">
                <CheckCircle2 className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
                <p className="leading-relaxed font-medium">
                  Esta operação altera exclusivamente a classificação cadastral dos produtos selecionados. Os códigos,
                  saldos, lotes, validades, custos e históricos operacionais serão preservados. O grupo de origem não
                  será excluído automaticamente.
                </p>
              </div>
            </div>
          )}

          {/* Passos 9 e 10: Resultado Validado */}
          {step === 'done' && resultSummary && (
            <div className="p-5 rounded-xl border border-emerald-200 bg-emerald-50/70 space-y-3">
              <div className="flex items-center gap-2.5 text-emerald-900 font-bold text-sm">
                <CheckCircle2 className="w-5 h-5 text-emerald-700" />
                <span>09–10. Unificação Executada e Validada com Sucesso</span>
              </div>
              <p className="text-emerald-950 leading-relaxed">{resultSummary.message}</p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 text-xs tabular-nums">
                <div className="p-3 rounded-lg bg-white border border-emerald-200">
                  <span className="text-slate-500 block">Produtos transferidos</span>
                  <strong className="text-base text-slate-900">{resultSummary.total_produtos_transferidos}</strong>
                </div>
                <div className="p-3 rounded-lg bg-white border border-emerald-200">
                  <span className="text-slate-500 block">Subgrupos movidos</span>
                  <strong className="text-base text-slate-900">{resultSummary.total_subgrupos_movidos}</strong>
                </div>
                <div className="p-3 rounded-lg bg-white border border-emerald-200">
                  <span className="text-slate-500 block">Grupo de origem excluído?</span>
                  <strong className="text-base text-teal-800">Não (preservado vazio)</strong>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2.5 shrink-0">
          {step === 'config' && (
            <>
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 text-xs font-semibold cursor-pointer"
              >
                CANCELAR
              </button>
              <button
                type="button"
                disabled={!preview || isLoadingPreview || !preview.permissoes?.autorizado}
                onClick={handleAvancarParaResumo}
                className="px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                REVISAR RESUMO DA UNIFICAÇÃO
              </button>
            </>
          )}

          {step === 'confirm' && (
            <>
              <button
                type="button"
                disabled={isExecuting}
                onClick={() => setStep('config')}
                className="px-4 py-2 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 text-xs font-semibold cursor-pointer"
              >
                VOLTAR
              </button>
              <button
                type="button"
                disabled={isExecuting}
                onClick={handleExecutarUnificacao}
                className="px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold flex items-center gap-2 cursor-pointer disabled:opacity-50"
              >
                {isExecuting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>EXECUTANDO UNIFICAÇÃO...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-4 h-4" />
                    <span>CONFIRMAR UNIFICAÇÃO</span>
                  </>
                )}
              </button>
            </>
          )}

          {step === 'done' && (
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-semibold cursor-pointer"
            >
              CONCLUIR E FECHAR
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
