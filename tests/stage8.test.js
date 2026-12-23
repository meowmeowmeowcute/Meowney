import { readFile, access } from 'node:fs/promises';
import { constants } from 'node:fs';

const results = [];
const assert = (condition, message) => { if (!condition) throw new Error(message); };
async function test(name, work) {
  try { await work(); results.push({ name, passed: true }); }
  catch (error) { results.push({ name, passed: false, message: error.message }); }
}

export async function runStage8Tests() {
  const root = new URL('../', import.meta.url);
  const read = (path) => readFile(new URL(path, root), 'utf8');
  await test('正式執行檔沒有 Prototype 假資料或正式環境測試依賴', async () => {
    const [app, html, packageJson] = await Promise.all([read('app.js'), read('index.html'), read('package.json')]);
    assert(!/Prototype|假資料|fake-indexeddb/i.test(app) && !/Prototype|假資料|fake-indexeddb/i.test(html), '正式應用仍含 Prototype 或測試依賴。');
    const packageData = JSON.parse(packageJson);
    assert(packageData.devDependencies?.['fake-indexeddb'] && !packageData.dependencies?.['fake-indexeddb'], 'fake-indexeddb 必須只存在於開發依賴。');
  });
  await test('正式應用沒有未要求的儲存、雲端或圖表依賴', async () => {
    const [app, html, css] = await Promise.all([read('app.js'), read('index.html'), read('styles.css')]);
    const applicationCode = `${app}\n${html}\n${css}`;
    assert(!/localStorage|sessionStorage|https?:\/\//i.test(applicationCode), '正式應用含有未允許的本機儲存或外部網路依賴。');
    assert(!/<canvas|chart|dashboard/i.test(applicationCode), '正式應用含有未要求的圖表或 Dashboard。');
  });
  await test('CSV 匯入介面會先預覽，並只透過原子匯入計畫寫入', async () => {
    const [app, html] = await Promise.all([read('app.js'), read('index.html')]);
    assert(app.includes('planCsvImport(fileText, await state.repository.getSnapshot())'), 'CSV 匯入缺少目前資料的預覽計畫。');
    assert(app.includes('state.repository.importCsvPlan(result.plan)'), 'CSV 匯入未使用原子資料庫寫入。');
    assert(html.includes('id="apply-csv-import"') && html.includes('確認匯入 CSV'), 'CSV 匯入確認入口不存在。');
  });
  await test('收入與其他類別的驗證、備註顯示及金額可見性符合介面規則', async () => {
    const [app, html, css] = await Promise.all([read('app.js'), read('index.html'), read('styles.css')]);
    assert(app.includes("$('#category-section').hidden = form.type !== 'expense';"), '收入的類別選擇區未正確隱藏。');
    assert(app.includes("selectedParent()?.allowsDirectExpense"), '其他類別沒有正確略過子類別驗證。');
    assert(app.includes('transactionNoteMarkup(transaction)'), '交易紀錄未輸出備註。');
    assert(html.includes('id="category-guidance"'), '其他類別缺少免子類別提示。');
    assert(app.includes("form.type === 'expense' ? { ...input, parentCategoryId: form.parentId, subcategoryId: form.categoryId") && app.includes("form.type === 'debt' ? { ...input, debtDirection: form.debtDirection } : input"), '收入表單仍送出類別關聯，或借貸表單未獨立處理。');
    assert(css.includes('.quick-entry-panel') && /\.transaction-note\s*\{[^}]*white-space:\s*pre-wrap/.test(css), '底部快速記帳區或完整備註顯示樣式缺失。');
  });
  await test('借貸支援消費欠款、獨立借貸、部分結清與手機快速操作', async () => {
    const [app, html, dataLayer, queryLogic, css] = await Promise.all([read('app.js'), read('index.html'), read('data-layer.js'), read('query-logic.js'), read('styles.css')]);
    assert(html.includes('id="transaction-type-cycle"') && app.includes("'transfer', 'debt'") && html.includes('id="debt-section"') && html.includes('id="debt-status-details"') && html.includes('id="debt-overview"'), '借貸新增、結清或未結清摘要入口不完整。');
    assert(dataLayer.includes('createDebtSettlement') && dataLayer.includes('calculateDebtRemaining') && dataLayer.includes("transaction.type === 'debt-settlement'"), '借貸資料層缺少部分結清或餘額計算。');
    assert(queryLogic.includes("!['expense', 'income'].includes(transaction.type)") && queryLogic.includes("transaction.debtDirection === 'receivable'"), '借貸仍可能重複計入收入支出。');
    assert(app.includes('renderDebtOverview()') && app.includes('saveDebtSettlement'), '借貸摘要或結清操作未接上。');
    assert(html.includes('id="fill-debt-remaining"') && app.includes('借入後帳戶增加') && app.includes('借出後帳戶減少'), '獨立借貸缺少明確現金流說明或快速結清。');
    assert(!app.includes("$('#debt-settlement-amount').focus()") && app.includes('input.blur();'), '「填入全部」後不應把焦點移到金額輸入框，否則手機會跳出數字鍵盤。');
    assert(!html.includes('<details id="more-options"') && !html.includes('<summary>更多設定') && !html.includes('id="more-options"'), '交易詳細設定不應再有額外的「更多設定」包裹層，欠款狀態應直接置於表單底部。');
    assert(app.includes("transaction.type !== 'debt-settlement'") && app.includes('查看／刪除'), '結清紀錄仍可能重複顯示備註或缺少可理解的操作提示。');
    assert(html.includes('id="debt-settlement-summary"') && app.includes("$('#number-pad').hidden = debtSettlementReadOnly") && app.includes("$('#quick-entry-panel').hidden = debtSettlementReadOnly"), '結清明細仍顯示無法操作的交易輸入控制項。');
    assert(html.indexOf('id="debt-section"') > html.indexOf('id="transaction-note-field"') && html.indexOf('id="debt-section"') > html.indexOf('id="category-section"'), '欠款狀態沒有移到表單底部，不常用功能仍排在前面。');
    assert(app.includes("'借入待還'") && app.includes("'借出待收'"), '獨立借貸在紀錄或摘要仍使用容易混淆的消費欠款名稱。');
  });
  await test('報銷、備註優先與日期層級符合交易介面規則', async () => {
    const [app, html, css] = await Promise.all([read('app.js'), read('index.html'), read('styles.css')]);
    assert(app.includes('createExpenseWithReimbursement') && app.includes('updateExpenseWithReimbursement') && app.includes("transaction.isReimbursement === true) return '報銷'"), '報銷新增或顯示流程缺失。');
    assert(app.includes('usesNoteAsPrimaryTitle(transaction)') && app.includes('relativeDateLabel(date)') && app.includes('reimbursementAmountText') && app.includes('updateReimbursementTransaction'), '其他支出／收入／報銷備註優先、報銷獨立金額或日期標示缺失。');
    assert(app.includes('transactionTitleMarkup(transaction)') && app.includes('class="transaction-kind"') && css.includes('.transaction-kind'), '報銷備註後的灰色標示缺失。');
    assert(html.includes('id="reimbursement-quick-toggle"') && !html.includes('id="reimbursement-note-input"') && !html.includes('id="reimbursement-amount-input"'), '報銷應為快速切換按鈕，且不應再有獨立的報銷備註或金額欄位。');
    assert(app.includes("note: state.form.note.trim() });") && !app.includes('reimbursementNote'), '報銷不應再能獨立輸入備註，應一律沿用原支出目前的備註。');
    assert(/\.transaction-row\s*\{[^}]*min-height:\s*(\d+)px/.exec(css)?.[1] >= 44 && css.includes('.transaction-title--note') && css.includes('.date-group__header h3 small'), '交易列密度、備註或日期視覺階級未更新，或觸控區域小於無障礙最小尺寸。');
  });
  await test('預計請款可查詢，且報銷會取消原支出的狀態', async () => {
    const [app, html, dataLayer] = await Promise.all([read('app.js'), read('index.html'), read('data-layer.js')]);
    assert(html.indexOf('id="planned-claim-toggle"') > html.indexOf('class="calculation-display"') && html.includes('id="query-claim-status"') && html.includes('id="planned-claim-query-list"'), '預計請款未整合到金額顯示區右側，或查詢入口不存在。');
    assert(app.includes("claimStatus: $('#query-claim-status').value") && app.includes("state.form.isPlannedClaim = !state.form.isPlannedClaim"), '預計請款表單或查詢沒有連接。');
    assert(dataLayer.includes('isPlannedClaim: false, claimBatchId: null, claimNote: null, reimbursementTransactionId: reimbursement.id'), '新增報銷時沒有自動取消預計請款。');
  });
  await test('可由預計請款選取項目建立一筆合併報銷收入', async () => {
    const [app, html, dataLayer] = await Promise.all([read('app.js'), read('index.html'), read('data-layer.js')]);
    assert(html.includes('id="create-batch-reimbursement"') && html.includes('id="claim-note-input"') && html.includes('會新增一筆合計報銷收入'), '合併報銷的建立、備註或說明入口不存在。');
    assert(app.includes('createBatchReimbursement(transactionIds') && app.includes('建立合併報銷'), '合併報銷選取與建立流程沒有連接。');
    assert(dataLayer.includes('async createBatchReimbursement') && dataLayer.includes('buildBatchReimbursementTransaction'), '合併報銷資料操作不存在。');
  });
  await test('合併報銷可直接進入、依帳戶安全選取並在完成後立即核對', async () => {
    const [app, html, css, requirements, uxNotes] = await Promise.all([read('app.js'), read('index.html'), read('styles.css'), read('PROJECT_REQUIREMENTS.md'), read('UX_IMPROVEMENTS.md')]);
    assert(html.includes('id="open-batch-reimbursement"') && app.includes('openBatchReimbursementFlow'), '紀錄頁缺少合併報銷捷徑。');
    assert(app.includes('claimAccountGroups(transactions)') && app.includes('data-select-claim-account') && app.includes('claim-selectable--blocked'), '候選項目沒有依帳戶分組或防止跨帳戶誤選。');
    assert(app.includes('groupReimbursementItems(transactions).map') && app.includes('data-claim-group=') && app.includes('input.indeterminate') && app.includes('class="claim-group__details"'), '候選項目沒有依子類別合併顯示，或無法整組勾選／逐筆調整。');
    assert(html.includes('id="claim-selected-count"') && html.includes('id="claim-selected-account"') && html.includes('id="claim-selected-total"'), '選取筆數、帳戶或合計金額摘要不完整。');
    assert(html.includes('id="clear-claim-selection"') && html.includes('id="cancel-batch-reimbursement"') && app.includes('clearClaimSelection') && app.includes('cancelBatchReimbursement'), '清除選取或取消整個流程的入口不完整。');
    assert(html.includes('id="action-dialog"') && html.includes('id="confirm-action-dialog"') && app.includes('requestCreateBatchReimbursement') && app.includes('onConfirm: createBatchReimbursement') && app.includes("openSheet(batch.reimbursement.id)"), '建立前確認或建立後直接核對明細的流程不存在。');
    assert(!app.includes('window.confirm(`將 ${selected.length} 筆支出合併為一筆'), '合併報銷確認不應仰賴原生 confirm 對話框（部分行動瀏覽器／PWA 環境可能不會正常顯示或被封鎖）。');
    assert(css.includes('.claim-selection-summary') && /\.text-action--compact\s*\{[^}]*min-height:\s*44px/.test(css) && /\.claim-account-group__heading \.button\s*\{[^}]*min-height:\s*44px/.test(css) && /\.claim-selection-controls \.button\s*\{[^}]*min-height:\s*44px/.test(css), '合併報銷摘要、入口、帳戶分組或手機觸控區樣式不完整。');
    assert(requirements.includes('合併報銷操作流程改善') && uxNotes.includes('合併報銷流程改善'), '合併報銷改善規格或紀錄未更新。');
  });
  await test('合併請款在列表簡潔顯示，明細會條列已報銷項目', async () => {
    const [app, html, css] = await Promise.all([read('app.js'), read('index.html'), read('styles.css')]);
    assert(app.includes("transaction.isBatchReimbursement === true) return '合併請款'") && app.includes('batchReimbursementItemsMarkup(transaction)') && app.includes('batchReimbursementReadOnly ? batchReimbursementItemsMarkup(form)'), '合併請款標題或明細條列流程缺失。');
    assert(html.includes('id="batch-reimbursement-details"') && html.includes('id="batch-reimbursement-items"'), '合併請款明細容器不存在。');
    assert(css.includes('.batch-reimbursement-items li') && css.includes("content: '•'"), '合併請款條列視覺樣式缺失。');
  });
  await test('已完成的合併報銷可一鍵取消並恢復原始待請款項目', async () => {
    const [app, html, dataLayer] = await Promise.all([read('app.js'), read('index.html'), read('data-layer.js')]);
    assert(app.includes("'取消合併報銷'") && app.includes("$('#delete-transaction').textContent") && html.includes('id="confirm-message"'), '合併報銷明細缺少明確的取消入口或影響說明。');
    assert(app.includes('確認取消合併') && app.includes('原始支出已恢復為預計請款'), '取消確認或完成提示不完整。');
    assert(dataLayer.includes("restorePlannedClaim ? { isPlannedClaim: true, claimBatchId: null, claimNote: null }"), '取消合併報銷沒有在資料層恢復預計請款狀態。');
  });
  await test('報銷收入不計收入，原始支出只計未報銷差額', async () => {
    const [app, html, queryLogic, requirements] = await Promise.all([read('app.js'), read('index.html'), read('query-logic.js'), read('PROJECT_REQUIREMENTS.md')]);
    assert(queryLogic.includes('Math.max(ownShare - reimbursement.amount, 0)') && queryLogic.includes('Math.max(ownShare - claimed, 0)') && queryLogic.includes('statisticalAmount: incomeExpenseAmount(transaction, transactions)'), '部分報銷沒有以自己負擔的金額計算未報銷差額。');
    assert(queryLogic.includes('current.amount += amount') && queryLogic.includes('total + incomeExpenseAmount(transaction)'), '未報銷差額沒有套用到類別統計。');
    assert(app.includes('incomeExpenseAmount(transaction, state.transactions)'), '交易紀錄的日期淨額沒有使用報銷差額。');
    assert(app.includes('已請款 -${currency(claimed)}') && app.includes('function transactionClaimNoteMarkup'), '部分報銷的查詢明細沒有說明原始金額與已請款金額。');
    assert(html.includes('原始支出只計入尚未報銷的部分') && requirements.includes('報銷統計口徑'), '介面說明或需求紀錄缺少部分報銷統計口徑。');
  });
  await test('請款比例快速選項預設只有 66% 與 100%，可在設定中新增／刪除並持久化，且清單預設收合', async () => {
    const [app, html] = await Promise.all([read('app.js'), read('index.html')]);
    assert(app.includes('const DEFAULT_CLAIM_RATIO_PRESETS = [66, 100]'), '請款比例預設選項不是只有 66% 與 100%。');
    assert(app.includes('state.claimRatioPresets') && !app.includes('CLAIM_RATIO_PRESETS.includes') && !app.includes('CLAIM_RATIO_PRESETS.map'), '請款比例選單沒有改用可設定的清單。');
    assert(app.includes("async function addClaimRatioPreset") && app.includes("async function removeClaimRatioPreset") && app.includes("state.repository.setSetting('claim-ratio-presets'"), '新增或刪除請款比例選項沒有持久化到設定。');
    assert(html.includes('id="claim-ratio-preset-body"') && /id="claim-ratio-preset-body"[^>]*\bhidden\b/.test(html), '請款比例選項清單預設應為收合狀態。');
    assert(html.includes('id="toggle-claim-ratio-presets"') && html.includes('>展開<') && app.includes("body.hidden = expanded"), '請款比例選項清單缺少展開／收合切換。');
    assert(html.includes('id="claim-ratio-preset-input"') && html.includes('id="claim-ratio-preset-form"'), '設定頁缺少新增請款比例選項的輸入介面。');
  });
  await test('常用範本可從記帳面板另存、於主頁一鍵套用，且新增、編輯與刪除集中在設定頁', async () => {
    const [app, html] = await Promise.all([read('app.js'), read('index.html')]);
    assert(html.includes('id="open-templates"') && /id="open-templates"[^>]*\bhidden\b/.test(html), '常用範本入口應在沒有範本時預設隱藏，且不應佔用主頁版面。');
    assert(app.includes('$(\'#open-templates\').hidden = state.templates.length === 0'), '常用範本入口沒有依範本數量動態顯示或隱藏。');
    assert(html.includes('id="template-picker"') && html.includes('id="template-picker-list"') && app.includes('function openTemplatePicker') && app.includes('function closeTemplatePicker'), '常用範本沒有以可點開的清單呈現。');
    assert(html.includes('id="save-as-template"') && app.includes('async function saveCurrentFormAsTemplate') && app.includes("state.repository.setSetting('transaction-templates', state.templates)"), '記帳面板缺少另存為範本的入口或沒有持久化。');
    assert(app.includes('async function useTemplate') && app.includes('date: todayValue(), time: timeValue()') && app.includes('await state.repository.createTransaction(input)'), '套用範本沒有以目前日期時間直接新增交易。');
    assert(app.includes('function templateIsValid') && app.includes('帳戶或類別已刪除'), '範本沒有處理帳戶或類別已被刪除的情況。');
    assert(html.includes('id="template-manager-list"') && app.includes('async function deleteTemplate') && html.includes('id="template-form"') && app.includes('data-edit-template') && app.includes('function showTemplateForm'), '範本管理應在設定頁提供新增、編輯與刪除。');
    assert(html.includes('id="template-planned-claim-input"') && app.includes('isPlannedClaim: form.isPlannedClaim === true') && app.includes("if (template.isPlannedClaim === true) Object.assign(input, { isPlannedClaim: true"), '範本沒有保留或套用預計請款狀態。');
    assert(html.includes('id="mark-subcategory-planned-claims"') && app.includes('state.repository.markPlannedClaims('), '查詢子類別時缺少一次加入預計請款的功能。');    assert(app.includes("if (!['expense', 'income', 'transfer'].includes(form.type)) return { message: '目前交易類型不支援存為範本。' };"), '範本不應涵蓋借貸類型交易。');
  });
  await test('高頻記帳、首次使用、驗證與返回流程已完成便利性改善', async () => {
    const [app, dataLayer, html, css, requirements, uxNotes] = await Promise.all([read('app.js'), read('data-layer.js'), read('index.html'), read('styles.css'), read('PROJECT_REQUIREMENTS.md'), read('UX_IMPROVEMENTS.md')]);
    assert(html.indexOf('class="number-pad"') > html.indexOf('id="category-section"') && html.includes('id="quick-entry-panel"'), '數字鍵盤未整合到底部快速操作區。');
    assert(/\.toast\s*\{[^}]*\btop:/.test(css) && !/\.toast\s*\{[^}]*\bbottom:/.test(css) && /\.toast\s*\{[^}]*pointer-events:\s*none/.test(css), '提示訊息不應出現在底部「記帳」按鈕上方，且不可攔截點擊，以免妨礙連續記帳。');
    assert(html.indexOf('id="transaction-type-cycle"') > html.indexOf('id="quick-entry-panel"') && app.includes("const types = ['expense', 'income', 'transfer', 'debt']"), '交易類型單鍵循環切換未放在底部操作區。');
    assert(html.includes('id="operator-cycle"') && html.includes('data-key="operator-cycle"') && app.includes("const operators = ['+', '-', '×', '÷']"), '四則運算沒有合併為可循環切換的單一按鍵。');
    assert(!html.includes('data-key="AC"') && !html.includes('data-key="="') && html.indexOf('data-key="backspace"') < html.indexOf('id="transaction-type-cycle"'), '已移除的 AC、等號或重新配置的刪除鍵仍不符合精簡版面。');
    assert(app.includes('useGrouping: false') && !html.includes('id="amount-label"'), '新增面板仍顯示金額分隔符或多餘的算式標籤。');
    assert(html.includes('id="amount-editor"') && html.includes('data-editor-key="AC"') && html.includes('data-editor-key="="') && app.includes('function calculatorKey') && app.includes('function confirmAmountEditor'), '報銷與借欠共用的隔離金額計算浮層不完整。');
    assert(app.includes("openAmountEditor('reimbursementAmountText'") && app.includes("openAmountEditor('debtAmountText'") && app.includes('state.amountEditor = { field, title, original, expression: original'), '額外金額欄位沒有使用獨立暫存狀態。');
    assert(app.includes('function clearFormValidation()') && app.includes('if (!form) return;\n  clearFormValidation();'), '重新顯示表單時沒有清除舊的紅框驗證狀態。');
    assert(app.includes('function appendAmount(key) {\n  clearFormValidation();'), '修正金額輸入後沒有立即清除目前的紅框驗證狀態。');
    assert(!app.includes('請在備註填寫借貸對象') && !dataLayer.includes('請在備註填寫欠款對象') && app.includes("'被欠款人／備註（選填）'") && app.includes("'欠款人／備註（選填）'"), '欠款人或被欠款人仍被當成必填欄位。');
    assert(css.includes('@keyframes amount-editor-panel-in') && css.includes('animation: amount-editor-panel-in'), '金額輸入浮層沒有彈出動畫。');
    assert(/\.number-pad\s*\{[^}]*grid-template-columns:\s*repeat\(5, 1fr\)[^}]*grid-template-rows:\s*repeat\(4/.test(css) && html.includes('id="date-quick-field"'), '手機鍵盤或日期快速按鈕配置不完整。');
    assert(/\.quick-entry-panel\s*\{[^}]*grid-template-rows:\s*52px minmax\(0, 1fr\)[^}]*overflow:\s*hidden/.test(css) && css.includes('.calculation-display .amount-expression') && css.includes('overflow-x: auto'), '獨立算式與結果顯示列或長算式水平查看功能不存在。');
    assert(!html.includes('id="quick-category-button"') && !html.includes('id="toggle-date-time"'), '介面仍保留重複分類或額外時間展開操作。');
    assert(html.indexOf('id="save-transaction"') > html.indexOf('id="quick-entry-panel"') && /\.quick-entry-panel\s*\{[^}]*max-height:\s*33\.333dvh/.test(css), '交易確認操作未固定在三分之一高度內。');
    assert(/\.bottom-sheet\s*\{[^}]*inset:\s*0[^}]*height:\s*100dvh/.test(css) && app.includes('beginSheetDrag') && app.includes('translateY(${deltaY}px)'), '全螢幕記帳或下拉關閉交互未完整。');
    assert(app.includes("setSetting('transaction-defaults'") && app.includes('validExpenseCategory') && app.includes('state.selectedAccountId'), '帳戶或類別預設沒有安全保存與驗證。');
    assert(app.includes('data-open-account-setup') && app.includes("account?.initialBalance ?? '0'"), '首次使用入口或初始餘額預設不存在。');
    assert(app.includes("scrollIntoView({ behavior: 'smooth', block: 'center' })") && css.includes('.validation-target--invalid'), '驗證錯誤沒有定位與標示缺漏欄位。');
    assert(app.includes("history.pushState({ meowney: true") && app.includes("window.addEventListener('popstate'") && app.includes('restoreHistoryView'), '應用內返回層級未建立。');
    assert(requirements.includes('操作便利性改善確認') && uxNotes.includes('尚未實作，等待後續決定'), '便利性規格或追蹤文件未更新。');
  });
  await test('匯入資料放進 HTML 屬性前必須跳脫引號，識別碼也不例外', async () => {
    const app = await read('app.js');
    const source = app.match(/const HTML_ESCAPES[\s\S]*?function escapeHTML\([\s\S]*?\n\}/)?.[0];
    assert(source && !source.includes('document.'), 'escapeHTML 不應依賴 innerHTML 序列化（不會跳脫引號）。');
    const escapeHTML = new Function(`${source}; return escapeHTML;`)();
    assert(escapeHTML(`"'<b>&`) === '&quot;&#39;&lt;b&gt;&amp;' && escapeHTML() === '' && escapeHTML(null) === '' && escapeHTML(0) === '0', 'escapeHTML 沒有完整跳脫屬性值需要的字元。');
    const raw = app.match(/="\$\{[\w.]*(?:\.id|Id|\.ids\.join\(','\))\}"/g) || [];
    assert(!raw.length, `識別碼未跳脫就放進 HTML 屬性：${raw.join('、')}`);
    assert(!app.includes('template-picker-row--${template.type}'), '範本類型來自備份檔，未跳脫就放進 class。');
  });
  await test('交付文件、離線資源與標準測試入口均已存在', async () => {
    for (const file of ['README.md', 'manifest.webmanifest', 'service-worker.js', 'backup-format.js', 'tests/run-node-tests.mjs']) {
      await access(new URL(file, root), constants.R_OK);
    }
    const readme = await read('README.md');
    assert(readme.includes('GitHub Pages 發布') && readme.includes('Android 最後人工驗收'), '交付文件缺少發布或 Android 人工驗收步驟。');
  });
  return results;
}
