import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { flushSync } from 'react-dom';
import DocumentPreview from '../components/DocumentPreview';
import ItemsEditor from '../components/ItemsEditor';
import { useAuth } from '../contexts/AuthContext';
import { useSettings } from '../contexts/SettingsContext';
import {
  CUSTOM_BANK_ACCOUNT_ID,
  bankAccountLabel,
  defaultBankAccount,
  usableBankAccounts,
} from '../lib/bankAccounts';
import { calcTotals, newItem } from '../lib/calc';
import {
  CLIENT_TYPE_LABELS,
  DOC_TYPES,
  DOC_TYPE_ORDER,
  editPath,
  listPath,
  newPath,
  printPath,
} from '../lib/docTypes';
import { calcDueDate, todayIso } from '../lib/format';
import { downloadSheetPdf, pdfFileName } from '../lib/pdf';
import {
  PL_APP_URL,
  plCompanyName,
  PL_CHARACTERS,
  PL_KIND_LABELS,
  PL_TYPES,
  blankPl,
  cleanPl,
  plMonth,
  plRecordedDateOnSave,
  validatePl,
} from '../lib/pl';
import { EMPTY_CLIENT, createClient, listClients, updateClient } from '../services/clients';
import {
  allocateDocumentNumber,
  createDocument,
  getDocument,
  isDocumentNumberTaken,
  peekNextDocumentNumber,
  syncCounterWithNumber,
  updateDocument,
} from '../services/documents';
import type { Client, ClientType, CompanySettings, DocType, DocumentData, Honorific, PlKind, PlLink } from '../types';

function blankDocument(type: DocType, s: CompanySettings, email: string): DocumentData {
  const issueDate = todayIso();
  // 請求書には既定の振込先を最初から入れておく
  const bank = type === 'invoice' ? defaultBankAccount(s) : null;
  return {
    type,
    number: '',
    // 作成画面では状態を選ばない。新しく作った帳票は「発行済」（入金済・支払済などは一覧のボタンで管理）
    status: 'issued',
    issueDate,
    clientId: null,
    clientType: 'corporate',
    clientName: '',
    clientHonorific: '御中',
    clientPostalCode: '',
    clientAddress: '',
    subject: '',
    items: [newItem()],
    notes: s.defaultNotes[type] ?? '',
    taxMode: s.defaultTaxMode,
    rounding: s.defaultRounding,
    withholdingEnabled: false,
    withholdingBaseMode: 'net',
    totals: { subtotal: 0, tax: 0, total: 0, byRate: [], withholdingBase: 0, withholdingTax: 0, payable: 0 },
    dueDate: type === 'invoice' ? calcDueDate(issueDate, s.invoiceDueDays) : '',
    validUntil: type === 'quote' ? calcDueDate(issueDate, s.quoteValidDays || 30) : '',
    bankInfo: bank?.text ?? '',
    bankAccountId: bank?.id ?? '',
    deliveryDate: type === 'delivery_note' ? issueDate : '',
    deliveryPlace: '',
    paymentTerms: '',
    receiptPurpose: '',
    paymentMethod: type === 'receipt' ? '銀行振込' : '',
    paidDate: '',
    withholdingPaidDate: '',
    paymentMemo: '',
    plRecordedDate: '',
    pl: null,
    sourceDocId: null,
    createdBy: email,
    updatedBy: email,
  };
}

/** 既存の帳票から別種別（同種別ならコピー）の新規帳票を作る。番号・日付・状態は新しくする */
function deriveDocument(src: DocumentData, srcId: string, type: DocType, s: CompanySettings, email: string): DocumentData {
  const base = blankDocument(type, s, email);
  const same = src.type === type;
  return {
    ...base,
    clientId: src.clientId,
    clientType: src.clientType,
    clientName: src.clientName,
    clientHonorific: src.clientHonorific,
    clientPostalCode: src.clientPostalCode,
    clientAddress: src.clientAddress,
    subject: src.subject,
    items: src.items.map((i) => ({ ...i, id: newItem().id })),
    notes: src.type === type ? src.notes : base.notes,
    taxMode: src.taxMode,
    rounding: src.rounding,
    withholdingEnabled: DOC_TYPES[type].supportsWithholding && src.withholdingEnabled,
    withholdingBaseMode: src.withholdingBaseMode,
    deliveryPlace: src.deliveryPlace ?? '',
    paymentTerms: src.paymentTerms ?? '',
    receiptPurpose: type === 'receipt' ? src.receiptPurpose || src.subject || 'お品代' : '',
    paymentMethod: src.paymentMethod || base.paymentMethod,
    // 請求書のコピーは PL の区分も引き継ぐ
    pl: same && type === 'invoice' && src.pl ? { ...src.pl } : null,
    // コピー時は同じ振込先を選ぶ（自社設定の内容が変わっていれば最新の内容にする）
    ...(same && src.bankAccountId ? copyBank(src, s) : {}),
    sourceDocId: srcId,
  };
}

/** 利用者に見せるエラー（「保存に失敗しました」を付けずに表示する） */
class UserError extends Error {}

function copyBank(src: DocumentData, s: CompanySettings): Pick<DocumentData, 'bankInfo' | 'bankAccountId'> {
  const acc = usableBankAccounts(s).find((a) => a.id === src.bankAccountId);
  if (acc) return { bankAccountId: acc.id, bankInfo: acc.text };
  return { bankAccountId: src.bankInfo ? CUSTOM_BANK_ACCOUNT_ID : '', bankInfo: src.bankInfo };
}

export default function DocumentEdit({ type: routeType }: { type: DocType }) {
  const { id } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { settings, loading: settingsLoading } = useSettings();
  const email = user?.email ?? '';

  const [doc, setDoc] = useState<DocumentData | null>(null);
  const [clients, setClients] = useState<Client[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [clientMessage, setClientMessage] = useState('');
  const [clientBusy, setClientBusy] = useState(false);
  const [notice, setNotice] = useState('');
  /** PDF 作成用に画面外へ描画する帳票（保存した内容） */
  const [pdfDoc, setPdfDoc] = useState<DocumentData | null>(null);
  const pdfRef = useRef<HTMLDivElement>(null);
  /** 新規保存直後に URL だけ /new → /:id に変えたとき、読み込み直しをしないための目印 */
  const justSavedId = useRef('');
  const [showPreview, setShowPreview] = useState(true);
  /** 作成画面に自動で入れた番号（利用者が書き換えていなければ、保存時にこの番号を確保する） */
  const autoNumber = useRef('');
  /** 編集中の帳票の元の番号（変更されたときだけ重複を確認する） */
  const [originalNumber, setOriginalNumber] = useState('');

  const fromId = params.get('from');

  useEffect(() => {
    listClients().then(setClients).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (settingsLoading) return;
    // 新規保存の直後（URL が /:id に変わっただけ）は、画面の内容をそのまま使う
    if (id && justSavedId.current === id) {
      justSavedId.current = '';
      return;
    }
    setError('');
    setNotice('');
    setDoc(null);
    (async () => {
      if (id) {
        const d = await getDocument(id);
        if (!d) throw new Error('帳票が見つかりません');
        const { id: _omit, ...rest } = d;
        void _omit;
        setOriginalNumber(rest.number);
        setDoc(rest);
      } else {
        const type = routeType;
        autoNumber.current = '';
        if (fromId) {
          const src = await getDocument(fromId);
          if (!src) throw new Error('複製元の帳票が見つかりません');
          setDoc(deriveDocument(src, fromId, type, settings, email));
        } else {
          setDoc(blankDocument(type, settings, email));
        }
      }
    })().catch((e) => setError(String(e instanceof Error ? e.message : e)));
  }, [id, routeType, fromId, settingsLoading, settings, email]);

  // 「保存しました」などのお知らせは 5 秒で消す
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(''), 5000);
    return () => window.clearTimeout(t);
  }, [notice]);

  // 保存時のエラーは画面の上に出るので、エラーが出たら上までスクロールして見えるようにする
  useEffect(() => {
    if (error && doc) window.scrollTo({ top: 0, behavior: 'smooth' });
    // doc は依存に含めない（入力のたびにスクロールしないように）
  }, [error]);

  // 作成画面では、次に付く番号を最初から番号欄に入れておく（発行日を変えたら入れ直す。書き換えた番号はそのまま）
  useEffect(() => {
    if (id || !doc) return;
    const prev = autoNumber.current;
    if (doc.number && doc.number !== prev) return;
    let cancelled = false;
    peekNextDocumentNumber(doc.type, doc.issueDate)
      .then((n) => {
        if (cancelled) return;
        setDoc((d) => (d && (!d.number || d.number === prev) ? { ...d, number: n } : d));
        autoNumber.current = n;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [id, doc?.type, doc?.issueDate]);

  const totals = useMemo(
    () =>
      doc
        ? calcTotals(doc.items, doc.taxMode, doc.rounding, {
            enabled: DOC_TYPES[doc.type].supportsWithholding && doc.withholdingEnabled,
            baseMode: doc.withholdingBaseMode,
          })
        : null,
    [doc?.items, doc?.taxMode, doc?.rounding, doc?.withholdingEnabled, doc?.withholdingBaseMode],
  );

  // 読み込みに失敗したときだけエラーのみを表示する（保存時のエラーは入力内容を残したまま上に表示）
  if (error && !doc) return <div className="page"><div className="alert alert-error">{error}</div></div>;
  if (!doc || !totals) return <div className="page"><p className="muted">読み込み中…</p></div>;
  // URL の種別と帳票の種別が違う場合は正しい URL に移動する
  if (id && doc.type !== routeType) return <Navigate to={editPath(doc.type, id)} replace />;

  const info = DOC_TYPES[doc.type];
  const set = <K extends keyof DocumentData>(key: K, value: DocumentData[K]) =>
    setDoc((d) => (d ? { ...d, [key]: value } : d));

  const selectClient = (clientId: string) => {
    const c = clients.find((x) => x.id === clientId);
    setDoc((d) =>
      d
        ? c
          ? {
              ...d,
              clientId: c.id,
              clientType: c.type,
              clientName: c.department ? `${c.name} ${c.department}` : c.name,
              clientHonorific: c.honorific,
              clientPostalCode: c.postalCode,
              clientAddress: c.address,
              withholdingEnabled: DOC_TYPES[d.type].supportsWithholding && c.withholding,
            }
          : { ...d, clientId: null }
        : d,
    );
  };

  /** 入力中の宛先を取引先マスタに新しく登録し、この帳票をその取引先に結び付ける */
  const registerClient = async () => {
    const name = doc.clientName.trim();
    if (!name) return;
    const same = clients.find((c) => c.name.trim() === name || `${c.name} ${c.department}`.trim() === name);
    if (same && !confirm(`同じ名前の取引先「${name}」がすでに登録されています。それでも新しく登録しますか？`)) return;
    setClientBusy(true);
    setClientMessage('');
    try {
      const input = {
        ...EMPTY_CLIENT,
        type: doc.clientType,
        name,
        honorific: doc.clientHonorific,
        postalCode: doc.clientPostalCode.trim(),
        address: doc.clientAddress.trim(),
        withholding: info.supportsWithholding && doc.withholdingEnabled,
      };
      const newId = await createClient(input);
      setClients((prev) => [...prev, { ...input, id: newId }].sort((a, b) => a.name.localeCompare(b.name, 'ja')));
      setDoc((d) => (d ? { ...d, clientId: newId } : d));
      setClientMessage(`「${name}」を取引先マスタに登録しました。`);
    } catch (e) {
      setClientMessage(`取引先の登録に失敗しました: ${String(e)}`);
    } finally {
      setClientBusy(false);
    }
  };

  /** 選んだ取引先のマスタ（区分・敬称・郵便番号・住所）を、入力中の内容で更新する */
  const updateClientMaster = async () => {
    const c = clients.find((x) => x.id === doc.clientId);
    if (!c) return;
    setClientBusy(true);
    setClientMessage('');
    try {
      const { id: cid, ...rest } = c;
      const input = {
        ...rest,
        type: doc.clientType,
        honorific: doc.clientHonorific,
        postalCode: doc.clientPostalCode.trim(),
        address: doc.clientAddress.trim(),
      };
      await updateClient(cid, input);
      setClients((prev) => prev.map((x) => (x.id === cid ? { ...input, id: cid } : x)));
      setClientMessage(`取引先マスタ「${c.name}」を更新しました。`);
    } catch (e) {
      setClientMessage(`取引先マスタの更新に失敗しました: ${String(e)}`);
    } finally {
      setClientBusy(false);
    }
  };

  const changeClientType = (t: ClientType) =>
    setDoc((d) => (d ? { ...d, clientType: t, clientHonorific: t === 'individual' ? '様' : '御中' } : d));

  const bankAccounts = usableBankAccounts(settings);
  const defaultBank = defaultBankAccount(settings);
  const bankSelectValue =
    doc.bankAccountId && (doc.bankAccountId === CUSTOM_BANK_ACCOUNT_ID || bankAccounts.some((a) => a.id === doc.bankAccountId))
      ? doc.bankAccountId
      : doc.bankInfo
        ? CUSTOM_BANK_ACCOUNT_ID
        : '';
  const selectBank = (accId: string) => {
    if (accId === CUSTOM_BANK_ACCOUNT_ID) return;
    const acc = bankAccounts.find((a) => a.id === accId);
    setDoc((d) => (d ? { ...d, bankAccountId: acc?.id ?? '', bankInfo: acc?.text ?? '' } : d));
  };

  const changeIssueDate = (v: string) => {
    setDoc((d) => {
      if (!d) return d;
      const next = { ...d, issueDate: v };
      // 新規作成時は発行日に合わせて支払期限を再計算
      if (!id && d.type === 'invoice') next.dueDate = calcDueDate(v, settings.invoiceDueDays);
      if (!id && d.type === 'quote') next.validUntil = calcDueDate(v, settings.quoteValidDays || 30);
      return next;
    });
  };

  const save = async (afterSave: 'stay' | 'print' | 'pdf') => {
    setError('');
    setNotice('');
    if (!doc.clientName.trim()) return setError(`${info.recipientLabel}を入力してください`);
    const items = doc.items.filter((i) => i.name.trim() || i.unitPrice);
    if (items.length === 0) return setError('明細を1行以上入力してください');
    const pl = doc.type === 'invoice' && doc.pl ? cleanPl(doc.pl) : null;
    if (pl) {
      const msg = validatePl(pl);
      if (msg) return setError(msg);
    }
    setSaving(true);
    try {
      const data: DocumentData = {
        ...doc,
        items,
        withholdingEnabled: info.supportsWithholding && doc.withholdingEnabled,
        totals: calcTotals(items, doc.taxMode, doc.rounding, {
          enabled: info.supportsWithholding && doc.withholdingEnabled,
          baseMode: doc.withholdingBaseMode,
        }),
        pl,
        updatedBy: email,
      };
      // PL に反映される請求書は自動で「PL記載済」にする
      data.plRecordedDate = plRecordedDateOnSave(data, todayIso());
      const number = data.number.trim();
      let docId = id;
      if (docId) {
        if (!number) throw new UserError('番号を入力してください');
        if (number !== originalNumber) {
          if (await isDocumentNumberTaken(data.type, number, docId)) {
            throw new UserError(`番号「${number}」はほかの${info.label}で使われています。別の番号にしてください。`);
          }
          await syncCounterWithNumber(data.type, number);
        }
        data.number = number;
        await updateDocument(docId, data);
      } else {
        if (!number || number === autoNumber.current) {
          // 自動で入れた番号のまま → 保存時に確保する（同時に作成した人がいれば次の番号になる）
          data.number = await allocateDocumentNumber(data.type, data.issueDate);
        } else {
          if (await isDocumentNumberTaken(data.type, number)) {
            throw new UserError(`番号「${number}」はほかの${info.label}で使われています。別の番号にしてください。`);
          }
          await syncCounterWithNumber(data.type, number);
          data.number = number;
        }
        data.createdBy = email;
        docId = await createDocument(data);
      }
      setDoc(data);
      setOriginalNumber(data.number);
      if (afterSave === 'print') {
        navigate(printPath(data.type, docId, 'print'), { replace: !id });
        return;
      }
      if (afterSave === 'pdf') {
        // 画面はそのままで、保存した内容を画面外に描画して PDF にする
        flushSync(() => setPdfDoc(data));
        const el = pdfRef.current?.querySelector<HTMLElement>('.sheet');
        try {
          if (!el) throw new Error('帳票を描画できませんでした');
          await downloadSheetPdf(el, pdfFileName([info.label, data.number, data.clientName]));
          setNotice('保存して、PDFをダウンロードしました。');
        } catch (e) {
          setError(`保存しましたが、PDFの作成に失敗しました: ${String(e)}`);
        } finally {
          setPdfDoc(null);
        }
      } else {
        setNotice('保存しました。');
      }
      if (!id) {
        // 新規作成 → URL を編集用に変える（画面は作り直さない）
        justSavedId.current = docId;
        navigate(editPath(data.type, docId), { replace: true });
      }
    } catch (e) {
      setError(e instanceof UserError ? e.message : `保存に失敗しました: ${String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const setPl = (patch: Partial<PlLink>) => setDoc((d) => (d && d.pl ? { ...d, pl: { ...d.pl, ...patch } } : d));
  const changePlKind = (kind: PlKind) =>
    setDoc((d) =>
      d && d.pl
        ? {
            ...d,
            pl: {
              ...d.pl,
              kind,
              type: PL_TYPES[kind][0] ?? '',
              venue: d.pl.venue || (kind === 'offline' ? d.subject : ''),
              content: d.pl.content || (kind === 'other' ? d.subject : ''),
            },
          }
        : d,
    );

  // 選んだ取引先の郵便番号・住所などを書き換えたか（マスタの更新ボタンを出す）
  const selectedClient = clients.find((c) => c.id === doc.clientId);
  const masterChanged = Boolean(
    selectedClient &&
      (selectedClient.type !== doc.clientType ||
        selectedClient.honorific !== doc.clientHonorific ||
        selectedClient.postalCode.trim() !== doc.clientPostalCode.trim() ||
        selectedClient.address.trim() !== doc.clientAddress.trim()),
  );

  const previewDoc: DocumentData = { ...doc, totals, number: doc.number || '（保存時に採番）' };
  const numberIsAuto = !id && doc.number !== '' && doc.number === autoNumber.current;

  return (
    <div className="page">
      <div className="page-head sticky-head">
        <h2>
          {info.label}
          {id ? `の編集 ${doc.number}` : 'の作成'}
        </h2>
        <div className="actions">
          <button className="btn" onClick={() => setShowPreview((v) => !v)}>
            プレビュー{showPreview ? 'を隠す' : 'を表示'}
          </button>
          <Link className="btn" to={listPath(doc.type)}>
            ← 一覧
          </Link>
          {id && (
            <>
              <button className="btn" onClick={() => navigate(newPath(doc.type, id))} title="この帳票をコピーして新規作成">
                コピー
              </button>
              <select
                className="btn"
                value=""
                onChange={(e) => e.target.value && navigate(newPath(e.target.value as DocType, id))}
              >
                <option value="">別の帳票を作成…</option>
                {DOC_TYPE_ORDER.filter((t) => t !== doc.type).map((t) => (
                  <option key={t} value={t}>
                    {DOC_TYPES[t].label}を作成
                  </option>
                ))}
              </select>
            </>
          )}
          <button className="btn" disabled={saving} onClick={() => void save('stay')}>
            保存
          </button>
          <button className="btn" disabled={saving} onClick={() => void save('print')}>
            保存して印刷
          </button>
          <button className="btn btn-primary" disabled={saving} onClick={() => void save('pdf')}>
            {saving ? '処理中…' : '保存してPDF'}
          </button>
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {notice && !error && (
        // 画面の右下に出す（上に差し込むと内容がずれてスクロール位置が動くため）
        <div className="toast" role="status">
          ✓ {notice}
        </div>
      )}
      {!settings.name && (
        <div className="alert">
          自社情報が未設定です。<Link to="/settings">自社設定</Link>で会社名・登録番号などを登録してください。
        </div>
      )}

      <div className={`editor ${showPreview ? 'with-preview' : ''}`}>
        <div className="editor-form">
          <section className="card">
            <h3>基本情報</h3>
            <div className="grid">
              <label>
                種別
                <select
                  value={doc.type}
                  disabled={Boolean(id)}
                  onChange={(e) => navigate(newPath(e.target.value as DocType), { replace: true })}
                >
                  {DOC_TYPE_ORDER.map((t) => (
                    <option key={t} value={t}>
                      {DOC_TYPES[t].label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                番号
                <input
                  value={doc.number}
                  placeholder="空欄なら保存時に自動で付けます"
                  onChange={(e) => set('number', e.target.value)}
                />
                <span className="field-hint">
                  {numberIsAuto
                    ? '自動で入れた番号です。書き換えることもできます。'
                    : '書き換えた番号は、保存時にほかと重複していないか確認します。'}
                </span>
              </label>
              <label>
                {doc.type === 'receipt' ? '領収日' : '発行日'}
                <input type="date" value={doc.issueDate} onChange={(e) => changeIssueDate(e.target.value)} />
              </label>
            </div>
          </section>

          <section className="card">
            <h3>{info.recipientLabel}</h3>
            <div className="grid">
              <label className="span-2">
                取引先マスタから選択
                <select value={doc.clientId ?? ''} onChange={(e) => selectClient(e.target.value)}>
                  <option value="">（直接入力）</option>
                  {clients.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                      {c.department ? ` ${c.department}` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                区分
                <select value={doc.clientType} onChange={(e) => changeClientType(e.target.value as ClientType)}>
                  {(Object.keys(CLIENT_TYPE_LABELS) as ClientType[]).map((t) => (
                    <option key={t} value={t}>
                      {CLIENT_TYPE_LABELS[t]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {doc.clientType === 'individual' ? '氏名（屋号）' : '名称'} *
                <input value={doc.clientName} onChange={(e) => set('clientName', e.target.value)} />
              </label>
              <label>
                敬称
                <select
                  value={doc.clientHonorific}
                  onChange={(e) => set('clientHonorific', e.target.value as Honorific)}
                >
                  <option value="御中">御中</option>
                  <option value="様">様</option>
                  <option value="">なし</option>
                </select>
              </label>
              <label>
                郵便番号
                <input value={doc.clientPostalCode} onChange={(e) => set('clientPostalCode', e.target.value)} />
              </label>
              <label className="span-2">
                住所
                <textarea rows={2} value={doc.clientAddress} onChange={(e) => set('clientAddress', e.target.value)} />
              </label>
              {(!doc.clientId && doc.clientName.trim()) || masterChanged || clientMessage ? (
                <div className="span-2 client-master-row">
                  {!doc.clientId && doc.clientName.trim() && (
                    <button type="button" className="btn btn-sm" disabled={clientBusy} onClick={() => void registerClient()}>
                      ＋ この内容で取引先マスタに登録
                    </button>
                  )}
                  {masterChanged && (
                    <button type="button" className="btn btn-sm" disabled={clientBusy} onClick={() => void updateClientMaster()}>
                      取引先マスタの内容を更新
                    </button>
                  )}
                  {clientMessage && <span className="small muted">{clientMessage}</span>}
                </div>
              ) : null}
            </div>
          </section>

          <section className="card">
            <h3>内容</h3>
            <div className="grid">
              <label className="span-2">
                件名
                <input value={doc.subject} onChange={(e) => set('subject', e.target.value)} />
              </label>
              {doc.type === 'invoice' && (
                <label>
                  お支払期限
                  <input type="date" value={doc.dueDate} onChange={(e) => set('dueDate', e.target.value)} />
                </label>
              )}
              {doc.type === 'quote' && (
                <label>
                  有効期限
                  <input type="date" value={doc.validUntil} onChange={(e) => set('validUntil', e.target.value)} />
                </label>
              )}
              {(doc.type === 'quote' || doc.type === 'purchase_order' || doc.type === 'delivery_note') && (
                <label>
                  {doc.type === 'delivery_note' ? '納品日' : '納期'}
                  <input type="date" value={doc.deliveryDate} onChange={(e) => set('deliveryDate', e.target.value)} />
                </label>
              )}
              {(doc.type === 'quote' || doc.type === 'purchase_order') && (
                <>
                  <label>
                    納品場所
                    <input value={doc.deliveryPlace} onChange={(e) => set('deliveryPlace', e.target.value)} />
                  </label>
                  <label>
                    支払条件
                    <input
                      value={doc.paymentTerms}
                      placeholder="例: 月末締め翌月末払い"
                      onChange={(e) => set('paymentTerms', e.target.value)}
                    />
                  </label>
                </>
              )}
              {doc.type === 'receipt' && (
                <>
                  <label className="span-2">
                    但し書き
                    <input
                      value={doc.receiptPurpose}
                      placeholder="例: お品代"
                      onChange={(e) => set('receiptPurpose', e.target.value)}
                    />
                  </label>
                  <label>
                    お支払方法
                    <input
                      list="payment-methods"
                      value={doc.paymentMethod}
                      onChange={(e) => set('paymentMethod', e.target.value)}
                    />
                    <datalist id="payment-methods">
                      <option value="現金" />
                      <option value="銀行振込" />
                      <option value="クレジットカード" />
                    </datalist>
                  </label>
                </>
              )}
              <label>
                税表示
                <select value={doc.taxMode} onChange={(e) => set('taxMode', e.target.value as DocumentData['taxMode'])}>
                  <option value="exclusive">外税（単価は税抜）</option>
                  <option value="inclusive">内税（単価は税込）</option>
                </select>
              </label>
              <label>
                消費税の端数処理
                <select value={doc.rounding} onChange={(e) => set('rounding', e.target.value as DocumentData['rounding'])}>
                  <option value="floor">切り捨て</option>
                  <option value="round">四捨五入</option>
                  <option value="ceil">切り上げ</option>
                </select>
              </label>
            </div>
          </section>

          {doc.type === 'invoice' && (
            <section className="card">
              <h3>PL管理への反映</h3>
              <div className="grid">
                <label className="checkbox span-2">
                  <input
                    type="checkbox"
                    checked={Boolean(doc.pl)}
                    onChange={(e) => set('pl', e.target.checked ? blankPl(doc.subject) : null)}
                  />
                  この請求書を PL管理の売上（日本）に反映する
                </label>
                {doc.pl && (
                  <>
                    <label>
                      区分
                      <select value={doc.pl.kind} onChange={(e) => changePlKind(e.target.value as PlKind)}>
                        {(Object.keys(PL_KIND_LABELS) as PlKind[]).map((k) => (
                          <option key={k} value={k}>
                            {PL_KIND_LABELS[k]}
                          </option>
                        ))}
                      </select>
                    </label>
                    {doc.pl.kind !== 'other' && (
                      <>
                        <label>
                          キャラクター *
                          <select
                            value={PL_CHARACTERS.includes(doc.pl.character) || !doc.pl.character ? doc.pl.character : '__other__'}
                            onChange={(e) => setPl({ character: e.target.value === '__other__' ? ' ' : e.target.value })}
                          >
                            <option value="" disabled>
                              選択してください
                            </option>
                            {PL_CHARACTERS.map((c) => (
                              <option key={c} value={c}>
                                {c}
                              </option>
                            ))}
                            <option value="__other__">その他（直接入力）</option>
                          </select>
                        </label>
                        {doc.pl.character !== '' && !PL_CHARACTERS.includes(doc.pl.character) && (
                          <label>
                            キャラクター名
                            <input
                              autoFocus
                              value={doc.pl.character.trimStart()}
                              onChange={(e) => setPl({ character: e.target.value || ' ' })}
                            />
                          </label>
                        )}
                        <label>
                          種別
                          <select value={doc.pl.type} onChange={(e) => setPl({ type: e.target.value })}>
                            {PL_TYPES[doc.pl.kind].map((t) => (
                              <option key={t} value={t}>
                                {t}
                              </option>
                            ))}
                          </select>
                        </label>
                      </>
                    )}
                    {doc.pl.kind === 'offline' && (
                      <label className="span-2">
                        お店・イベント名 *
                        <input value={doc.pl.venue} onChange={(e) => setPl({ venue: e.target.value })} />
                      </label>
                    )}
                    {doc.pl.kind === 'other' && (
                      <label className="span-2">
                        案件内容 *
                        <input value={doc.pl.content} onChange={(e) => setPl({ content: e.target.value })} />
                      </label>
                    )}
                    {(() => {
                      const name = plCompanyName(doc.pl.kind, doc.clientName, clients.find((c) => c.id === doc.clientId)?.name);
                      if (name === null) return null;
                      return (
                        <div className="span-2 pl-company">
                          {doc.pl.kind === 'license' ? 'ライセンシー' : '会社名'}：<strong>{name || '（宛先を入力してください）'}</strong>
                          <span className="hint">宛先の会社名から「株式会社」などを省いて自動で入ります</span>
                        </div>
                      );
                    })()}
                    <div className="hint span-2">
                      税込合計 ¥{totals.total.toLocaleString('ja-JP')} を、お支払期限の月（
                      {plMonth(doc).replace('-', '年').replace(/年0?/, '年')}月）の日本の売上として
                      <a href={PL_APP_URL} target="_blank" rel="noreferrer">
                        PL管理
                      </a>
                      に反映します（円 → 元は PL管理の設定レートで換算）。保存すると「PL記載済」になります。下書き・取消の請求書は反映されません。
                    </div>
                  </>
                )}
              </div>
            </section>
          )}

          {info.supportsWithholding && (
            <section className="card">
              <h3>源泉徴収</h3>
              <div className="grid">
                <label className="checkbox span-2">
                  <input
                    type="checkbox"
                    checked={doc.withholdingEnabled}
                    onChange={(e) => set('withholdingEnabled', e.target.checked)}
                  />
                  源泉徴収税（所得税及び復興特別所得税）を差し引く
                </label>
                {doc.withholdingEnabled && (
                  <>
                    <label>
                      対象額
                      <select
                        value={doc.withholdingBaseMode}
                        onChange={(e) => set('withholdingBaseMode', e.target.value as DocumentData['withholdingBaseMode'])}
                      >
                        <option value="net">税抜金額（消費税を区分記載）</option>
                        <option value="gross">税込金額</option>
                      </select>
                    </label>
                    <div className="hint">
                      税率: 100万円以下の部分 10.21%、100万円超の部分 20.42%（1円未満切り捨て）。
                      <br />
                      物品の購入代金など、源泉徴収の対象外の明細は「源泉」のチェックを外してください。
                      <br />
                      ※報酬と一緒に支払う旅費・交通費（実費精算を含む）も原則として対象です。交通機関・ホテルへ直接支払った分は対象外です。
                    </div>
                  </>
                )}
                {!doc.withholdingEnabled && doc.clientType === 'individual' && (
                  <div className="hint span-2">
                    個人へのデザイン料・原稿料・講演料・翻訳料・士業への報酬などは源泉徴収の対象になる場合があります。
                  </div>
                )}
              </div>
            </section>
          )}

          <section className="card">
            <h3>明細</h3>
            <ItemsEditor
              items={doc.items}
              rounding={doc.rounding}
              showWithholding={info.supportsWithholding && doc.withholdingEnabled}
              onChange={(items) => set('items', items)}
            />
            <div className="totals-inline">
              <span>小計 ¥{totals.subtotal.toLocaleString('ja-JP')}</span>
              <span>消費税 ¥{totals.tax.toLocaleString('ja-JP')}</span>
              <strong>合計 ¥{totals.total.toLocaleString('ja-JP')}</strong>
            </div>
            {info.supportsWithholding && doc.withholdingEnabled && (
              <div className="totals-inline">
                <span>
                  源泉徴収税（対象 ¥{totals.withholdingBase.toLocaleString('ja-JP')}） −¥
                  {totals.withholdingTax.toLocaleString('ja-JP')}
                </span>
                <strong>差引支払額 ¥{totals.payable.toLocaleString('ja-JP')}</strong>
              </div>
            )}
          </section>

          <section className="card">
            <h3>その他</h3>
            <div className="grid">
              {doc.type === 'invoice' && (
                <div className="span-2 bank-field">
                  <label>
                    お振込先
                    <select value={bankSelectValue} onChange={(e) => selectBank(e.target.value)}>
                      {bankAccounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {bankAccountLabel(a, settings.bankAccounts.indexOf(a))}
                          {a.id === defaultBank?.id ? '（既定）' : ''}
                        </option>
                      ))}
                      {bankSelectValue === CUSTOM_BANK_ACCOUNT_ID && (
                        <option value={CUSTOM_BANK_ACCOUNT_ID}>この請求書に保存されている振込先</option>
                      )}
                      <option value="">振込先を記載しない</option>
                    </select>
                  </label>
                  {doc.bankInfo ? (
                    <div className="bank-preview pv-pre">{doc.bankInfo}</div>
                  ) : bankAccounts.length === 0 ? (
                    <div className="hint">
                      振込先が登録されていません。<Link to="/settings">自社設定</Link>で登録してください。
                    </div>
                  ) : null}
                </div>
              )}
              <label className="span-2">
                備考
                <textarea rows={3} value={doc.notes} onChange={(e) => set('notes', e.target.value)} />
              </label>
            </div>
          </section>
        </div>

        {showPreview && (
          <div className="editor-preview">
            <div className="preview-scale">
              <DocumentPreview doc={previewDoc} company={settings} />
            </div>
          </div>
        )}
      </div>
      {pdfDoc && (
        <div className="pdf-render" ref={pdfRef} aria-hidden>
          <DocumentPreview doc={pdfDoc} company={settings} />
        </div>
      )}
    </div>
  );
}
