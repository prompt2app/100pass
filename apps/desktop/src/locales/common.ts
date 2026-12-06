// Strings for api.ts (item kinds, field names) and shared words. Keys are namespaced "common.*".
// Keep the three tables in sync: same keys, same {placeholders}.
const zh = {
  "common.kind.login": "登录",
  "common.kind.note": "安全笔记",
  "common.kind.card": "银行卡",
  "common.kind.identity": "身份信息",
  "common.field.cardholder": "持卡人",
  "common.field.number": "卡号",
  "common.field.expiry": "有效期",
  "common.field.cvv": "安全码",
  "common.field.pin": "取款密码",
  "common.field.exp_month": "到期月",
  "common.field.exp_year": "到期年",
  "common.field.brand": "卡组织",
  "common.field.full_name": "姓名",
  "common.field.id_number": "身份证号",
  "common.field.phone": "手机号",
  "common.field.email": "邮箱",
  "common.field.address": "地址",
} as Record<string, string>;

const en: Record<string, string> = {
  "common.kind.login": "Login",
  "common.kind.note": "Secure Note",
  "common.kind.card": "Card",
  "common.kind.identity": "Identity",
  "common.field.cardholder": "Cardholder",
  "common.field.number": "Card number",
  "common.field.expiry": "Expiry",
  "common.field.cvv": "Security code",
  "common.field.pin": "PIN",
  "common.field.exp_month": "Expiry month",
  "common.field.exp_year": "Expiry year",
  "common.field.brand": "Card brand",
  "common.field.full_name": "Full name",
  "common.field.id_number": "ID number",
  "common.field.phone": "Phone",
  "common.field.email": "Email",
  "common.field.address": "Address",
};

const ja: Record<string, string> = {
  "common.kind.login": "ログイン",
  "common.kind.note": "セキュアノート",
  "common.kind.card": "カード",
  "common.kind.identity": "個人情報",
  "common.field.cardholder": "カード名義人",
  "common.field.number": "カード番号",
  "common.field.expiry": "有効期限",
  "common.field.cvv": "セキュリティコード",
  "common.field.pin": "暗証番号",
  "common.field.exp_month": "有効期限（月）",
  "common.field.exp_year": "有効期限（年）",
  "common.field.brand": "ブランド",
  "common.field.full_name": "氏名",
  "common.field.id_number": "身分証番号",
  "common.field.phone": "電話番号",
  "common.field.email": "メールアドレス",
  "common.field.address": "住所",
};

export default { zh, en, ja };
