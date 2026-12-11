import { MeowneyRepository, calculateAccountBalances, deleteDatabase } from '../data-layer.js';
import { createBackup, exportTransactionsCsv, parseBackupText, planCsvImport, validateBackup, validateCsvImport } from '../backup-format.js';
import { runTransactionQuery } from '../query-logic.js';

const results = [];
const assert = (condition, message) => { if (!condition) throw new Error(message); };
async function test(name, work) {
  try { await work(); results.push({ name, passed: true }); }
  catch (error) { results.push({ name, passed: false, message: error.message }); }
}
const clone = (value) => JSON.parse(JSON.stringify(value));

export async function runStage7Tests() {
  const sourceName = `meowney-stage7-source-${crypto.randomUUID()}`;
  const targetName = `meowney-stage7-target-${crypto.randomUUID()}`;
  const csvTargetName = `meowney-stage7-csv-${crypto.randomUUID()}`;
  const atomicTargetName = `meowney-stage7-atomic-${crypto.randomUUID()}`;
  const stalePlanTargetName = `meowney-stage7-stale-plan-${crypto.randomUUID()}`;
  let source;
  let target;
  let csvTarget;
  let atomicTarget;
  let stalePlanTarget;
  try {
    source = await MeowneyRepository.open({ databaseName: sourceName });
    target = await MeowneyRepository.open({ databaseName: targetName });
    csvTarget = await MeowneyRepository.open({ databaseName: csvTargetName });
    atomicTarget = await MeowneyRepository.open({ databaseName: atomicTargetName });
    stalePlanTarget = await MeowneyRepository.open({ databaseName: stalePlanTargetName });
    const cash = await source.createAccount({ name: '現金', initialBalance: 1000 });
    const bank = await source.createAccount({ name: '銀行', initialBalance: 500 });
    const food = await source.createParentCategory({ name: '吃喝' });
    const meal = await source.createSubcategory({ parentCategoryId: food.id, name: '餐飲' });
    const other = await source.createParentCategory({ name: '其他', allowsDirectExpense: true });
    await source.createTransaction({ type: 'expense', amount: 125.5, accountId: cash.id, parentCategoryId: food.id, subcategoryId: meal.id, note: '含逗號, 換行\n與 "引號"', date: '2026-08-24', time: '12:30' });
    await source.createTransaction({ type: 'income', amount: 300, accountId: bank.id, note: '餐費補助', date: '2026-08-25', time: '09:00' });
    await source.createTransaction({ type: 'transfer', amount: 80, sourceAccountId: bank.id, targetAccountId: cash.id, note: '轉存', date: '2026-08-25', time: '18:00' });
    const plannedExpense = await source.createTransaction({ type: 'expense', amount: 10, accountId: cash.id, parentCategoryId: other.id, note: '零星支出', isPlannedClaim: true, date: '2026-08-25', time: '19:00' });
    await source.createBatchReimbursement([plannedExpense.id], '八月零星費用', '2026-08-26', '08:00');
    await source.createExpenseWithReimbursement({ type: 'expense', amount: 60, accountId: cash.id, parentCategoryId: food.id, subcategoryId: meal.id, note: '客戶晚餐', date: '2026-08-25', time: '20:00' }, { amount: 30, note: '已送公司請款' });
    await source.setSetting('initial-parent-categories-created', true);
    const sourceSnapshot = await source.getSnapshot();
    const backup = createBackup(sourceSnapshot, '2026-08-25T12:00:00.000Z');

    await test('JSON 完整備份可經驗證並在乾淨資料庫完整還原', async () => {
      const parsed = parseBackupText(JSON.stringify(backup));
      assert(parsed.valid, '完整備份未通過驗證。');
      await target.replaceAll(parsed.data);
      const restored = await target.getSnapshot();
      assert(JSON.stringify(restored) === JSON.stringify(sourceSnapshot), '還原後資料與來源備份不一致。');
      const balances = calculateAccountBalances(restored.accounts, restored.transactions);
      assert(balances.get(cash.id) === 924.5 && balances.get(bank.id) === 720, '還原後帳戶餘額錯誤。');
      const query = runTransactionQuery(restored.transactions, { parentCategoryId: food.id }, '2026-08-25');
      assert(query.expenseTotal === 155.5 && query.incomeTotal === 0, '無類別收入不應納入母類別統計，部分報銷則只應計入未報銷差額。');
    });

    await test('無效 JSON 備份不會修改既有資料', async () => {
      const before = await target.getSnapshot();
      const invalidBackup = clone(backup);
      invalidBackup.data.transactions[0].amount = 0;
      const validated = validateBackup(invalidBackup);
      assert(!validated.valid, '無效備份被錯誤接受。');
      assert(JSON.stringify(await target.getSnapshot()) === JSON.stringify(before), '驗證失敗後資料被改動。');
    });

    await test('還原寫入失敗會回滾，不留下部分資料', async () => {
      const before = await target.getSnapshot();
      const brokenSnapshot = clone(sourceSnapshot);
      brokenSnapshot.accounts.push(clone(brokenSnapshot.accounts[0]));
      let failed = false;
      try { await target.replaceAll(brokenSnapshot); } catch { failed = true; }
      assert(failed, '重複資料的還原沒有失敗。');
      assert(JSON.stringify(await target.getSnapshot()) === JSON.stringify(before), '還原失敗後留下部分資料。');
    });

    await test('CSV 可保留 UTF-8 中文、逗號、換行與引號並通過自身驗證', async () => {
      const csv = exportTransactionsCsv(sourceSnapshot.transactions);
      const validated = validateCsvImport(csv);
      assert(csv.startsWith('\uFEFF') && validated.valid && validated.recordCount === sourceSnapshot.transactions.length, '標準 CSV 驗證失敗。');
      assert(csv.includes('"含逗號, 換行\n與 ""引號"""'), 'CSV 未正確跳脫特殊字元。');
      const income = sourceSnapshot.transactions.find((transaction) => transaction.type === 'income');
      assert(income.parentCategoryId === null && income.subcategoryId === null, '測試收入應為無類別資料。');
      const directExpense = sourceSnapshot.transactions.find((transaction) => transaction.isDirectParentExpense === true);
      assert(directExpense?.parentCategoryNameSnapshot === '其他' && directExpense.subcategoryId === null && directExpense.isPlannedClaim === false && directExpense.reimbursementTransactionId && csv.includes('合併報銷'), '其他類別支出或合併報銷未正確保留在 JSON／CSV 資料中。');
      const batchReimbursement = sourceSnapshot.transactions.find((transaction) => transaction.isBatchReimbursement === true);
      assert(batchReimbursement?.amount === 10 && batchReimbursement.note.includes('八月零星費用') && batchReimbursement.note.includes('零星支出') && batchReimbursement.reimbursementExpenseIds.includes(directExpense.id), 'CSV 未保留合併報銷收入與項目備註。');
      const reimbursement = sourceSnapshot.transactions.find((transaction) => transaction.isReimbursement === true && transaction.isBatchReimbursement !== true);
      const reimbursementExpense = sourceSnapshot.transactions.find((transaction) => transaction.id === reimbursement?.reimbursementExpenseId);
      assert(reimbursement?.amount === 30 && reimbursement?.note === '已送公司請款' && reimbursementExpense?.amount === 60 && reimbursementExpense?.reimbursementTransactionId === reimbursement.id && csv.includes('報銷支出交易ID'), 'CSV 未保留部分報銷與備註關聯。');
    });

    await test('CSV 預覽會正確統計新增、建立帳戶與建立類別，並可原子匯入', async () => {
      const csv = exportTransactionsCsv(sourceSnapshot.transactions);
      const plan = planCsvImport(csv, await csvTarget.getSnapshot());
      assert(plan.valid, `CSV 匯入計畫錯誤：${plan.error}`);
      assert(plan.summary.newTransactions === 7 && plan.summary.skippedTransactions === 0 && plan.summary.createdAccounts === 2 && plan.summary.createdParentCategories === 2 && plan.summary.createdSubcategories === 1 && plan.summary.conflictCount === 0, 'CSV 預覽統計錯誤。');
      await csvTarget.importCsvPlan(plan.plan);
      const imported = await csvTarget.getSnapshot();
      assert(imported.accounts.length === 2 && imported.accounts.every((account) => account.initialBalance === 0), '缺少帳戶沒有依名稱以初始餘額 0 建立。');
      assert(imported.parentCategories.length === 2 && imported.subcategories.length === 1 && imported.transactions.length === 7, 'CSV 類別或交易沒有完整匯入。');
      assert(imported.transactions.some((transaction) => transaction.isDirectParentExpense === true && transaction.parentCategoryNameSnapshot === '其他'), 'CSV 沒有完整匯入其他類別支出。');
      assert(imported.transactions.some((transaction) => transaction.isBatchReimbursement === true && transaction.note.includes('八月零星費用') && transaction.reimbursementExpenseIds?.length === 1), 'CSV 沒有完整匯入合併報銷狀態。');
      assert(imported.transactions.some((transaction) => transaction.isReimbursement === true && transaction.note === '已送公司請款'), 'CSV 沒有完整匯入報銷交易。');
      const retry = planCsvImport(csv, imported);
      assert(retry.valid && retry.summary.newTransactions === 0 && retry.summary.skippedTransactions === 7, '完全相同的既有交易沒有正確跳過。');
    });

    await test('既有交易內容不同或 CSV 內重複 ID 都會衝突且不寫入', async () => {
      const csv = exportTransactionsCsv(sourceSnapshot.transactions);
      const before = await csvTarget.getSnapshot();
      const changed = planCsvImport(csv.replace('125.5', '126'), before);
      assert(!changed.valid && changed.summary.conflictCount === 1, '既有交易內容不同沒有被視為衝突。');
      assert(JSON.stringify(await csvTarget.getSnapshot()) === JSON.stringify(before), '衝突預覽意外改動資料。');
      const simple = exportTransactionsCsv([sourceSnapshot.transactions.find((transaction) => transaction.type === 'income')]);
      const [header, record] = simple.trimEnd().split('\r\n');
      const duplicate = planCsvImport(`${header}\r\n${record}\r\n${record}\r\n`, before);
      assert(!duplicate.valid && duplicate.summary.conflictCount === 1, 'CSV 內重複 ID 沒有被視為衝突。');
    });

    await test('CSV 確認前略過交易若已變更，整批仍會拒絕寫入', async () => {
      await stalePlanTarget.replaceAll(sourceSnapshot);
      const existing = sourceSnapshot.transactions.find((transaction) => transaction.type === 'income' && transaction.isReimbursement !== true);
      const plan = planCsvImport(exportTransactionsCsv([existing]), await stalePlanTarget.getSnapshot());
      assert(plan.valid && plan.summary.skippedTransactions === 1 && plan.plan.skippedTransactions.length === 1, '既有交易略過計畫錯誤。');
      await stalePlanTarget.updateTransaction(existing.id, { amount: existing.amount + 1 });
      const before = await stalePlanTarget.getSnapshot();
      let failed = false;
      try { await stalePlanTarget.importCsvPlan(plan.plan); } catch { failed = true; }
      assert(failed, '預覽後已變更的略過交易仍被錯誤接受。');
      assert(JSON.stringify(await stalePlanTarget.getSnapshot()) === JSON.stringify(before), '略過交易衝突後意外寫入任何資料。');
    });

    await test('缺少的帳戶與類別可只依名稱建立必要結構', async () => {
      const nameOnlyTargetName = `meowney-stage7-name-only-${crypto.randomUUID()}`;
      const nameOnlyTarget = await MeowneyRepository.open({ databaseName: nameOnlyTargetName });
      try {
        const csv = exportTransactionsCsv(sourceSnapshot.transactions).replaceAll(cash.id, '').replaceAll(food.id, '').replaceAll(meal.id, '').replaceAll(other.id, '');
        const plan = planCsvImport(csv, await nameOnlyTarget.getSnapshot());
        assert(plan.valid && plan.summary.createdAccounts === 2 && plan.summary.createdParentCategories === 2 && plan.summary.createdSubcategories === 1, '名稱式帳戶或類別建立計畫錯誤。');
        await nameOnlyTarget.importCsvPlan(plan.plan);
        assert((await nameOnlyTarget.getSnapshot()).transactions.length === 7, '名稱式 CSV 匯入失敗。');
      } finally {
        nameOnlyTarget.close();
        await deleteDatabase(nameOnlyTargetName);
      }
    });

    await test('CSV 寫入中途失敗會完整回滾，不留下部分帳戶、類別或交易', async () => {
      const plan = planCsvImport(exportTransactionsCsv(sourceSnapshot.transactions), await atomicTarget.getSnapshot());
      const brokenPlan = clone(plan.plan);
      brokenPlan.transactionsToCreate.push(clone(brokenPlan.transactionsToCreate[0]));
      let failed = false;
      try { await atomicTarget.importCsvPlan(brokenPlan); } catch { failed = true; }
      assert(failed, '故意重複的 CSV 匯入沒有失敗。');
      const snapshot = await atomicTarget.getSnapshot();
      assert(snapshot.accounts.length === 0 && snapshot.parentCategories.length === 0 && snapshot.subcategories.length === 0 && snapshot.transactions.length === 0, 'CSV 寫入失敗後留下部分資料。');
    });

    await test('CSV 格式錯誤只回報驗證錯誤，不會改動資料', async () => {
      const invalid = validateCsvImport('交易識別,類型\r\nabc,expense');
      assert(!invalid.valid, '欄位錯誤的 CSV 被錯誤接受。');
      assert(JSON.stringify(await source.getSnapshot()) === JSON.stringify(sourceSnapshot), 'CSV 驗證意外改動正式資料。');
    });

    await test('CSV 不接受非支出的預計請款或已報銷原支出仍保留標籤', async () => {
      const income = sourceSnapshot.transactions.find((transaction) => transaction.type === 'income' && transaction.isReimbursement !== true);
      const [incomeHeader, incomeRecord] = exportTransactionsCsv([income]).trimEnd().split('\r\n');
      const incomeCells = incomeRecord.split(',');
      incomeCells[17] = '是';
      const incomeCsv = `${incomeHeader}\r\n${incomeCells.join(',')}\r\n`;
      assert(!validateCsvImport(incomeCsv).valid, '收入的預計請款欄位被錯誤接受。');
      const reimbursement = sourceSnapshot.transactions.find((transaction) => transaction.isReimbursement === true && transaction.isBatchReimbursement !== true);
      const expense = sourceSnapshot.transactions.find((transaction) => transaction.id === reimbursement.reimbursementExpenseId);
      const invalidPair = exportTransactionsCsv([{ ...expense, isPlannedClaim: true }, reimbursement]);
      assert(!validateCsvImport(invalidPair).valid, '已報銷原支出的預計請款欄位被錯誤接受。');
    });

    await test('合併報銷的 CSV 與 JSON 金額不一致時會拒絕整批資料', async () => {
      const directExpense = sourceSnapshot.transactions.find((transaction) => transaction.note === '零星支出');
      const batchReimbursement = sourceSnapshot.transactions.find((transaction) => transaction.isBatchReimbursement === true);
      const invalidReimbursement = { ...batchReimbursement, amount: batchReimbursement.amount + 1 };
      const invalidCsv = exportTransactionsCsv([directExpense, invalidReimbursement]);
      assert(!validateCsvImport(invalidCsv).valid, '合併報銷金額不一致的 CSV 被錯誤接受。');
      const invalidBackup = clone(backup);
      invalidBackup.data.transactions.find((transaction) => transaction.id === batchReimbursement.id).amount += 1;
      assert(!validateBackup(invalidBackup).valid, '合併報銷金額不一致的 JSON 被錯誤接受。');
    });

    await test('請款比例低於 100% 的合併請款可安全匯出並經 CSV／JSON 重新匯入', async () => {
      const ratioSourceName = `meowney-stage7-ratio-source-${crypto.randomUUID()}`;
      const ratioTargetName = `meowney-stage7-ratio-target-${crypto.randomUUID()}`;
      let ratioSource;
      let ratioTarget;
      try {
        ratioSource = await MeowneyRepository.open({ databaseName: ratioSourceName });
        ratioTarget = await MeowneyRepository.open({ databaseName: ratioTargetName });
        const ratioCash = await ratioSource.createAccount({ name: '現金', initialBalance: 0 });
        const ratioFood = await ratioSource.createParentCategory({ name: '吃喝' });
        const ratioMeal = await ratioSource.createSubcategory({ parentCategoryId: ratioFood.id, name: '餐飲' });
        const expenseHalf = await ratioSource.createTransaction({ type: 'expense', amount: 1234, claimRatio: 50, accountId: ratioCash.id, parentCategoryId: ratioFood.id, subcategoryId: ratioMeal.id, isPlannedClaim: true, date: '2026-09-05', time: '09:00' });
        const expenseFull = await ratioSource.createTransaction({ type: 'expense', amount: 45, accountId: ratioCash.id, parentCategoryId: ratioFood.id, subcategoryId: ratioMeal.id, isPlannedClaim: true, date: '2026-09-05', time: '09:05' });
        const batch = await ratioSource.createBatchReimbursement([expenseHalf.id, expenseFull.id], '比例 CSV 測試', '2026-09-06', '09:00');
        assert(batch.reimbursement.amount === 655, `50% 與 100% 混合的合併請款應為 610+45=655，實際為 ${batch.reimbursement.amount}`);

        const ratioSnapshot = await ratioSource.getSnapshot();
        assert(validateBackup(createBackup(ratioSnapshot)).valid, '含請款比例的 JSON 備份未通過驗證。');

        const csv = exportTransactionsCsv(ratioSnapshot.transactions);
        assert(csv.split('\r\n')[0].includes('請款比例'), 'CSV 標頭應包含請款比例欄位。');
        assert(csv.includes(',50\r\n') || csv.includes(',50,'), 'CSV 應保留 50% 的請款比例數值。');
        const plan = planCsvImport(csv, await ratioTarget.getSnapshot());
        assert(plan.valid, `含請款比例的 CSV 無法建立匯入計畫：${plan.error}`);
        await ratioTarget.importCsvPlan(plan.plan);
        const imported = await ratioTarget.listTransactions();
        const importedHalfExpense = imported.find((transaction) => transaction.id === expenseHalf.id);
        const importedBatch = imported.find((transaction) => transaction.id === batch.reimbursement.id);
        assert(importedHalfExpense?.claimRatio === 50, 'CSV 匯入沒有保留支出的請款比例。');
        assert(importedBatch?.amount === 655, 'CSV 匯入的合併請款金額沒有依請款比例正確重新計算。');
        assert(importedBatch?.reimbursementAmountsByExpenseId?.[expenseHalf.id] === 610 && importedBatch?.reimbursementAmountsByExpenseId?.[expenseFull.id] === 45, 'CSV 匯入沒有重建各項目的請款金額明細。');

        const repeatPlan = planCsvImport(csv, await ratioTarget.getSnapshot());
        assert(repeatPlan.valid && repeatPlan.summary.skippedTransactions === 3 && repeatPlan.summary.newTransactions === 0, '含請款比例的交易重複匯入沒有安全跳過。');
      } finally {
        ratioSource?.close();
        ratioTarget?.close();
        await deleteDatabase(ratioSourceName);
        await deleteDatabase(ratioTargetName);
      }
    });

    await test('跨帳戶合併報銷與含欠款的預計請款可安全匯出並經 JSON／CSV 重新匯入', async () => {
      const sourceName = `meowney-stage7-cross-source-${crypto.randomUUID()}`;
      const targetName = `meowney-stage7-cross-target-${crypto.randomUUID()}`;
      let source;
      let target;
      try {
        source = await MeowneyRepository.open({ databaseName: sourceName });
        target = await MeowneyRepository.open({ databaseName: targetName });
        const crossCash = await source.createAccount({ name: '現金', initialBalance: 0 });
        const crossPost = await source.createAccount({ name: '郵局', initialBalance: 0 });
        const crossFood = await source.createParentCategory({ name: '吃喝' });
        const crossMeal = await source.createSubcategory({ parentCategoryId: crossFood.id, name: '餐飲' });
        const base = { type: 'expense', parentCategoryId: crossFood.id, subcategoryId: crossMeal.id, isPlannedClaim: true, date: '2026-12-01', time: '09:00' };
        const owed = await source.createTransaction({ ...base, amount: 1000, accountId: crossCash.id, debtDirection: 'receivable', debtAmount: 400, note: '朋友欠我 400' });
        const plain = await source.createTransaction({ ...base, amount: 120, accountId: crossPost.id, time: '09:05' });
        const batch = await source.createBatchReimbursement([owed.id, plain.id], '跨帳戶備份測試', '2026-12-02', '09:00', crossPost.id);
        assert(batch.reimbursement.amount === 720, `跨帳戶合併報銷應為 600+120=720，實際為 ${batch.reimbursement.amount}`);
        const snapshot = await source.getSnapshot();
        const jsonCheck = validateBackup(createBackup(snapshot));
        assert(jsonCheck.valid, `跨帳戶或含欠款的合併報銷 JSON 備份未通過驗證：${jsonCheck.error}`);
        const plan = planCsvImport(exportTransactionsCsv(snapshot.transactions), await target.getSnapshot());
        assert(plan.valid, `跨帳戶或含欠款的合併報銷 CSV 無法建立匯入計畫：${plan.error}`);
        await target.importCsvPlan(plan.plan);
        const importedBatch = (await target.listTransactions()).find((transaction) => transaction.id === batch.reimbursement.id);
        assert(importedBatch?.amount === 720 && importedBatch.reimbursementAmountsByExpenseId?.[owed.id] === 600, 'CSV 匯入後合併報銷金額或欠款支出的請款明細錯誤。');
      } finally {
        source?.close();
        target?.close();
        await deleteDatabase(sourceName);
        await deleteDatabase(targetName);
      }
    });

    await test('獨立借貸與部分結清可安全匯出及匯入 JSON、CSV', async () => {
      const debtTargetName = `meowney-stage7-debt-${crypto.randomUUID()}`;
      let debtTarget;
      try {
        const debt = await source.createTransaction({ type: 'debt', amount: 500, debtDirection: 'receivable', accountId: cash.id, note: '借給同學', date: '2026-08-27', time: '10:00' });
        const settlement = await source.createDebtSettlement(debt.id, { amount: 120, accountId: bank.id, date: '2026-08-28', time: '11:00' });
        const latestSnapshot = await source.getSnapshot();
        assert(validateBackup(createBackup(latestSnapshot)).valid, '含借貸的 JSON 備份未通過驗證。');
        const csv = exportTransactionsCsv([debt, settlement]);
        assert(validateCsvImport(csv).valid, '含借貸的 CSV 未通過驗證。');
        debtTarget = await MeowneyRepository.open({ databaseName: debtTargetName });
        const plan = planCsvImport(csv, await debtTarget.getSnapshot());
        assert(plan.valid, '含借貸的 CSV 無法建立匯入計畫。');
        await debtTarget.importCsvPlan(plan.plan);
        const imported = await debtTarget.listTransactions();
        assert(imported.length === 2 && imported.some((item) => item.debtSourceId === debt.id), '借貸來源與部分結清關聯未完整匯入。');
        const repeated = planCsvImport(csv, await debtTarget.getSnapshot());
        assert(repeated.valid && repeated.summary.skippedTransactions === 2 && repeated.summary.newTransactions === 0, '重複匯入相同借貸 CSV 未安全略過。');
      } finally {
        debtTarget?.close();
        await deleteDatabase(debtTargetName);
      }
    });
  } finally {
    source?.close();
    target?.close();
    csvTarget?.close();
    atomicTarget?.close();
    stalePlanTarget?.close();
    await deleteDatabase(sourceName);
    await deleteDatabase(targetName);
    await deleteDatabase(csvTargetName);
    await deleteDatabase(atomicTargetName);
    await deleteDatabase(stalePlanTargetName);
  }
  return results;
}
