import type { ItemInventario } from '../types/index.ts';
import { round4, parseDecimal } from './numberUtils.ts';

export function normalizeLoteStr(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return 'S/ LOTE';
  const up = s.toUpperCase();
  if (up === 'SEM LOTE' || up === 'S/ LOTE' || up === 'S/L' || up === 'N/A' || up === 'LOTE-PADRAO') {
    return 'S/ LOTE';
  }
  return up;
}

export function normalizeValidadeStr(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  return s.slice(0, 10);
}

export function getCanonicalItemKey(it: {
  produto_id: number;
  lote_id?: number | null;
  numero_lote?: string | null;
  data_validade?: string | null;
}): string {
  const pid = Number(it.produto_id);
  if (it.lote_id && Number(it.lote_id) > 0) {
    return `${pid}::L:${Number(it.lote_id)}`;
  }
  const lotNorm = normalizeLoteStr(it.numero_lote);
  const valNorm = normalizeValidadeStr(it.data_validade);
  if (valNorm) {
    return `${pid}::N:${lotNorm}::V:${valNorm}`;
  }
  return `${pid}::N:${lotNorm}`;
}

export function getAllCandidateKeys(it: {
  produto_id: number;
  lote_id?: number | null;
  numero_lote?: string | null;
  data_validade?: string | null;
}): string[] {
  const pid = Number(it.produto_id);
  const lotNorm = normalizeLoteStr(it.numero_lote);
  const valNorm = normalizeValidadeStr(it.data_validade);
  const keys: string[] = [];
  if (it.lote_id && Number(it.lote_id) > 0) {
    keys.push(`${pid}::L:${Number(it.lote_id)}`);
  }
  if (valNorm) {
    keys.push(`${pid}::N:${lotNorm}::V:${valNorm}`);
  } else {
    keys.push(`${pid}::N:${lotNorm}`);
  }
  return keys;
}

export function buildLogicalLinkKey(it: {
  produto_id: number;
  numero_lote?: string | null;
  data_validade?: string | null;
}): string {
  const pid = Number(it.produto_id);
  const lotNorm = normalizeLoteStr(it.numero_lote);
  const valNorm = normalizeValidadeStr(it.data_validade);
  return `${pid}::LOG:${lotNorm}::V:${valNorm}`;
}

export interface InvItemBaseline {
  existeNoServidor: boolean;
  desconhecida?: boolean;
  id?: number | null;
  lote_id?: number | null;
  numero_lote: string;
  data_validade: string;
  quantidade_fisica: number;
  contado: boolean | null;
}

export interface DirtyItemEntry {
  item: ItemInventario;
  base: InvItemBaseline;
  editedAt?: string;
}

export interface RemovedItemEntry {
  id?: number;
  produto_id: number;
  lote_id?: number | null;
  numero_lote?: string | null;
  data_validade?: string | null;
  base?: InvItemBaseline;
}

export interface InvHeaderSnapshot {
  codigo?: string;
  data: string;
  hora: string;
  empresa_id?: number;
  centro_custo_id: number | '';
  zera_por_lote: number;
  zera_nao_listados: number;
  observacao: string;
}

export function headerEquals(a: InvHeaderSnapshot | null | undefined, b: InvHeaderSnapshot | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    String(a.data || '') === String(b.data || '') &&
    String(a.hora || '') === String(b.hora || '') &&
    Number(a.centro_custo_id || 0) === Number(b.centro_custo_id || 0) &&
    Number(a.zera_por_lote || 0) === Number(b.zera_por_lote || 0) &&
    Number(a.zera_nao_listados || 0) === Number(b.zera_nao_listados || 0) &&
    String(a.observacao || '') === String(b.observacao || '')
  );
}

export function makeItemBaseline(
  it: Partial<ItemInventario> | null | undefined,
  existeNoServidor: boolean,
  contadoOverride?: boolean | null
): InvItemBaseline {
  const qtdFis = Math.max(0, round4(parseDecimal(it?.quantidade_fisica ?? it?.quantidade_sistema ?? 0, 0)));
  const contadoVal =
    contadoOverride !== undefined
      ? contadoOverride
      : (it as any)?.contado === true
      ? true
      : (it as any)?.contado === false
      ? false
      : null;

  return {
    existeNoServidor,
    id: it?.id ?? null,
    lote_id: it?.lote_id ?? null,
    numero_lote: normalizeLoteStr(it?.numero_lote),
    data_validade: normalizeValidadeStr(it?.data_validade),
    quantidade_fisica: qtdFis,
    contado: contadoVal,
  };
}

export function isBaselineEquivalent(a: InvItemBaseline | null | undefined, b: InvItemBaseline | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.desconhecida || b.desconhecida) return false;
  if (a.numero_lote !== b.numero_lote) return false;
  if (a.data_validade !== b.data_validade) return false;

  const aCounted = a.contado === true ? true : a.contado === false ? false : null;
  const bCounted = b.contado === true ? true : b.contado === false ? false : null;
  if (aCounted !== bCounted) return false;

  // Se ambos estão explicitamente não contados, são equivalentes independentemente de saldo de sistema
  if (aCounted === false && bCounted === false) return true;

  return Math.abs(round4(a.quantidade_fisica) - round4(b.quantidade_fisica)) <= 1e-6;
}

export function resolveServerItemCounted(
  it: ItemInventario,
  serverCountedKeys: Set<string>,
  rastreioDisponivel: boolean
): boolean | null {
  const candidates = getAllCandidateKeys(it);
  if (candidates.some((k) => serverCountedKeys.has(k))) return true;
  if ((it as any).contado === true) return true;
  if ((it as any).contado === false) return false;
  if (!rastreioDisponivel) return null;
  return false;
}

export interface InvSyncConflictItem {
  key: string;
  produto_id: number;
  produto_codigo: string;
  produto_nome: string;
  unidade_medida: string;
  numero_lote: string;
  data_validade: string | null;
  base: InvItemBaseline;
  localItem: ItemInventario | null; // null quando exclusão local conflita com edição no servidor
  localDeleted?: boolean;
  serverItem: ItemInventario | null; // null quando item foi removido no servidor
  serverCounted: boolean | null;
  resolution: 'local' | 'server';
}

export interface ReconcileWithServerResult {
  mergedItens: ItemInventario[];
  mergedCountedKeys: Set<string>;
  nextDirtyMap: Map<string, DirtyItemEntry>;
  nextRemovedItems: RemovedItemEntry[];
  newServerBaselineMap: Map<string, InvItemBaseline>;
  conflicts: InvSyncConflictItem[];
  alreadySavedCount: number;
  autoAppliedCount: number;
  headerConflict: {
    baseHeader: InvHeaderSnapshot | null;
    localHeader: InvHeaderSnapshot;
    serverHeader: InvHeaderSnapshot;
  } | null;
  nextDirtyHeader: boolean;
}

export function reconcileWithServer(params: {
  serverItens: ItemInventario[];
  serverCountedKeys: Set<string>;
  serverRastreioDisponivel: boolean;
  dirtyEntries: Array<{ key: string; entry: DirtyItemEntry }>;
  removedItems?: RemovedItemEntry[];
  draftServerSeq?: number | null;
  currentServerSeq: number;
  headerState?: {
    localHeader: InvHeaderSnapshot;
    baseHeader: InvHeaderSnapshot | null;
    serverHeader: InvHeaderSnapshot;
    dirtyHeader: boolean;
  };
}): ReconcileWithServerResult {
  const {
    serverItens,
    serverCountedKeys,
    serverRastreioDisponivel,
    dirtyEntries,
    removedItems = [],
    draftServerSeq,
    currentServerSeq,
    headerState,
  } = params;

  const newServerBaselineMap = new Map<string, InvItemBaseline>();
  const serverByCanonical = new Map<string, number>();
  const serverById = new Map<number, number>();
  const serverByLink = new Map<string, number>();

  const workingItens: ItemInventario[] = serverItens.map((it, idx) => {
    const countedState = resolveServerItemCounted(it, serverCountedKeys, serverRastreioDisponivel);
    const enriched: ItemInventario = { ...it, contado: countedState };
    const cKey = getCanonicalItemKey(enriched);
    const baseline = makeItemBaseline(enriched, true, countedState);
    newServerBaselineMap.set(cKey, baseline);
    if (!serverByCanonical.has(cKey)) serverByCanonical.set(cKey, idx);
    if (enriched.id && !serverById.has(Number(enriched.id))) serverById.set(Number(enriched.id), idx);
    const lKey = buildLogicalLinkKey(enriched);
    if (!serverByLink.has(lKey)) serverByLink.set(lKey, idx);
    return enriched;
  });

  const mergedCountedKeys = new Set<string>(serverCountedKeys);
  const nextDirtyMap = new Map<string, DirtyItemEntry>();
  const nextRemovedItems: RemovedItemEntry[] = [];
  const conflicts: InvSyncConflictItem[] = [];
  let alreadySavedCount = 0;
  let autoAppliedCount = 0;

  const findServerIndex = (it: {
    id?: number | null;
    produto_id: number;
    lote_id?: number | null;
    numero_lote?: string | null;
    data_validade?: string | null;
  }): number => {
    const cKey = getCanonicalItemKey(it);
    if (serverByCanonical.has(cKey)) return serverByCanonical.get(cKey)!;
    if (it.id && serverById.has(Number(it.id))) return serverById.get(Number(it.id))!;
    const lKey = buildLogicalLinkKey(it);
    if (serverByLink.has(lKey)) return serverByLink.get(lKey)!;
    return -1;
  };

  for (const { entry } of dirtyEntries) {
    const localItem = entry.item;
    if (!localItem || !localItem.produto_id) continue;

    const srvIdx = findServerIndex({
      id: localItem.id ?? entry.base?.id,
      produto_id: localItem.produto_id,
      lote_id: localItem.lote_id ?? entry.base?.lote_id,
      numero_lote: localItem.numero_lote,
      data_validade: localItem.data_validade,
    });
    const srvItem = srvIdx >= 0 ? workingItens[srvIdx] : null;
    const srvBase = srvItem
      ? newServerBaselineMap.get(getCanonicalItemKey(srvItem)) || makeItemBaseline(srvItem, true, srvItem.contado ?? null)
      : null;

    const localContado = localItem.contado === false ? false : localItem.contado === true ? true : null;
    const localState = makeItemBaseline(localItem, Boolean(entry.base?.existeNoServidor), localContado);

    // Determina baseline efetiva (suportando rascunhos legados salvos sem base explícita)
    let effectiveBase: InvItemBaseline;
    if (entry.base && !entry.base.desconhecida) {
      effectiveBase = entry.base;
    } else if (draftServerSeq !== undefined && draftServerSeq !== null && Number(draftServerSeq) >= Number(currentServerSeq)) {
      effectiveBase = srvBase ? { ...srvBase } : makeItemBaseline(localItem, false, false);
    } else if (srvBase && srvBase.contado === false) {
      effectiveBase = { ...srvBase };
    } else {
      effectiveBase = {
        ...makeItemBaseline(localItem, Boolean(srvBase), null),
        desconhecida: true,
      };
    }

    // Caso 1: Estado local já está idêntico no servidor -> já persistido! Descarta pendência com segurança.
    if (srvBase && isBaselineEquivalent(localState, srvBase)) {
      alreadySavedCount++;
      continue;
    }

    // Caso 2: Item novo inserido localmente (não existia no servidor quando criado)
    if (!effectiveBase.existeNoServidor) {
      if (!srvBase || !srvItem) {
        // Servidor ainda não tem este lote -> reaplica automaticamente sem conflito
        const canonicalNew = getCanonicalItemKey(localItem);
        const appliedItem: ItemInventario = {
          ...localItem,
          id: undefined,
          diferenca: round4(Number(localItem.quantidade_fisica || 0) - Number(localItem.quantidade_sistema || 0)),
        };
        workingItens.unshift(appliedItem);
        nextDirtyMap.set(canonicalNew, {
          item: appliedItem,
          base: { ...effectiveBase, existeNoServidor: false },
          editedAt: entry.editedAt,
        });
        if (appliedItem.contado === true) {
          getAllCandidateKeys(appliedItem).forEach((ck) => mergedCountedKeys.add(ck));
        }
        autoAppliedCount++;
      } else {
        // Servidor já recebeu esse mesmo lote com outra contagem -> conflito real para conferência
        const cKey = getCanonicalItemKey(srvItem);
        conflicts.push({
          key: cKey,
          produto_id: srvItem.produto_id,
          produto_codigo: srvItem.produto_codigo || '',
          produto_nome: srvItem.produto_nome || '',
          unidade_medida: srvItem.unidade_medida || '',
          numero_lote: normalizeLoteStr(srvItem.numero_lote),
          data_validade: normalizeValidadeStr(srvItem.data_validade) || null,
          base: effectiveBase,
          localItem,
          serverItem: srvItem,
          serverCounted: srvBase.contado,
          resolution: 'server',
        });
      }
      continue;
    }

    // Caso 3: Item existia no servidor no momento da baseline, mas foi removido do servidor
    if (!srvItem || !srvBase) {
      const cKey = getCanonicalItemKey(localItem);
      conflicts.push({
        key: cKey,
        produto_id: localItem.produto_id,
        produto_codigo: localItem.produto_codigo || '',
        produto_nome: localItem.produto_nome || '',
        unidade_medida: localItem.unidade_medida || '',
        numero_lote: normalizeLoteStr(localItem.numero_lote),
        data_validade: normalizeValidadeStr(localItem.data_validade) || null,
        base: effectiveBase,
        localItem,
        serverItem: null,
        serverCounted: null,
        resolution: 'server',
      });
      continue;
    }

    // Caso 4: Item no servidor NÃO mudou desde a baseline -> reaplica com segurança sobre o server_seq atualizado
    if (!effectiveBase.desconhecida && isBaselineEquivalent(srvBase, effectiveBase)) {
      const mergedKey = getCanonicalItemKey(srvItem);
      const qSis = round4(parseDecimal(srvItem.quantidade_sistema, 0));
      const qFis =
        localContado === false
          ? qSis
          : Math.max(0, round4(parseDecimal(localItem.quantidade_fisica, qSis)));
      const appliedItem: ItemInventario = {
        ...srvItem,
        id: srvItem.id,
        lote_id: srvItem.lote_id ?? localItem.lote_id ?? null,
        quantidade_sistema: qSis,
        quantidade_fisica: qFis,
        diferenca: localContado === false ? 0 : round4(qFis - qSis),
        contado: localContado,
      };
      workingItens[srvIdx] = appliedItem;
      nextDirtyMap.set(mergedKey, {
        item: appliedItem,
        base: srvBase,
        editedAt: entry.editedAt,
      });
      if (localContado === false) {
        getAllCandidateKeys(appliedItem).forEach((ck) => mergedCountedKeys.delete(ck));
      } else if (localContado === true) {
        getAllCandidateKeys(appliedItem).forEach((ck) => mergedCountedKeys.add(ck));
      }
      autoAppliedCount++;
      continue;
    }

    // Caso 5: Conflito real (servidor mudou OU rascunho antigo sem baseline segura diverge de contagem gravada no servidor)
    const conflictKey = getCanonicalItemKey(srvItem);
    conflicts.push({
      key: conflictKey,
      produto_id: srvItem.produto_id,
      produto_codigo: srvItem.produto_codigo || '',
      produto_nome: srvItem.produto_nome || '',
      unidade_medida: srvItem.unidade_medida || '',
      numero_lote: normalizeLoteStr(srvItem.numero_lote),
      data_validade: normalizeValidadeStr(srvItem.data_validade) || null,
      base: effectiveBase,
      localItem,
      serverItem: srvItem,
      serverCounted: srvBase.contado,
      resolution: 'server',
    });
  }

  // Reconciliação de itens removidos localmente
  for (const rem of removedItems) {
    if (!rem || !rem.produto_id) continue;
    const srvIdx = findServerIndex(rem);
    if (srvIdx < 0) {
      // Já foi removido no servidor
      alreadySavedCount++;
      continue;
    }
    const srvItem = workingItens[srvIdx];
    const srvBase =
      newServerBaselineMap.get(getCanonicalItemKey(srvItem)) || makeItemBaseline(srvItem, true, srvItem.contado ?? null);

    if (rem.base && !rem.base.desconhecida && isBaselineEquivalent(srvBase, rem.base)) {
      // Não sofreu alteração concorrente -> pode re-enfileirar remoção com id atualizado
      workingItens.splice(srvIdx, 1);
      // Reindexa mapas simples caso outros itens removidos venham depois
      serverByCanonical.clear();
      serverById.clear();
      serverByLink.clear();
      workingItens.forEach((it, idx) => {
        const ck = getCanonicalItemKey(it);
        if (!serverByCanonical.has(ck)) serverByCanonical.set(ck, idx);
        if (it.id && !serverById.has(Number(it.id))) serverById.set(Number(it.id), idx);
        const lk = buildLogicalLinkKey(it);
        if (!serverByLink.has(lk)) serverByLink.set(lk, idx);
      });
      nextRemovedItems.push({
        id: srvItem.id,
        produto_id: srvItem.produto_id,
        lote_id: srvItem.lote_id ?? null,
        numero_lote: srvItem.numero_lote ?? null,
        data_validade: srvItem.data_validade ?? null,
        base: srvBase,
      });
      autoAppliedCount++;
    } else {
      // Alguém editou este item no servidor enquanto usuário local tentava remover -> conflito
      const conflictKey = getCanonicalItemKey(srvItem);
      conflicts.push({
        key: conflictKey,
        produto_id: srvItem.produto_id,
        produto_codigo: srvItem.produto_codigo || '',
        produto_nome: srvItem.produto_nome || '',
        unidade_medida: srvItem.unidade_medida || '',
        numero_lote: normalizeLoteStr(srvItem.numero_lote),
        data_validade: normalizeValidadeStr(srvItem.data_validade) || null,
        base: rem.base || { ...srvBase, desconhecida: true },
        localItem: null,
        localDeleted: true,
        serverItem: srvItem,
        serverCounted: srvBase.contado,
        resolution: 'server',
      });
    }
  }

  let headerConflict: ReconcileWithServerResult['headerConflict'] = null;
  let nextDirtyHeader = false;
  if (headerState && headerState.dirtyHeader) {
    if (headerEquals(headerState.localHeader, headerState.serverHeader)) {
      nextDirtyHeader = false;
    } else if (!headerState.baseHeader || headerEquals(headerState.serverHeader, headerState.baseHeader)) {
      nextDirtyHeader = true;
    } else {
      headerConflict = {
        baseHeader: headerState.baseHeader,
        localHeader: headerState.localHeader,
        serverHeader: headerState.serverHeader,
      };
      nextDirtyHeader = false;
    }
  }

  return {
    mergedItens: workingItens,
    mergedCountedKeys,
    nextDirtyMap,
    nextRemovedItems,
    newServerBaselineMap,
    conflicts,
    alreadySavedCount,
    autoAppliedCount,
    headerConflict,
    nextDirtyHeader,
  };
}
