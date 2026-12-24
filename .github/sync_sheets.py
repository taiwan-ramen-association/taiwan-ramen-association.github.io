# -*- coding: utf-8 -*-
"""總表（Google Sheet 的「總表csv」）和 data/data.json 的同步，由 workflows/sync-sheets.yml 呼叫。

  pull：總表 → data.json（每 12 小時）。資料不對就整輪停下，什麼都不寫。
  push：data.json → 總表（pull 之後，以及有人推 data.json 時）。

兩個方向都比三份資料：
  base ＝上次同步時的 data.json（那個 commit 記在 refs/sheet/synced）
  head ＝現在的 data.json
  總表 ＝現在的內容
總表上跟 base 不同的格子＝有人在總表改過，套進 head；兩邊都改過同一格時用 head 的。
其他格子和店家順序都照 head，所以沒有人改的地方，data.json 一個字都不會動。

草稿＝還不能發號的列（看不出縣市、沒有店名，或跟現有的店同名同地址）：留在總表原位，不進 data.json。
規則說明在 notes 的 MANUAL §三，測試在 notes 的 tests/sync_sheets_test.py。
"""
import collections
import datetime
import difflib
import json
import os
import re
import subprocess
import sys
import unicodedata

SPREADSHEET_ID = '1kS00wVDgdg11ejcC85Y4_utJ4jaywgUpb-KrhFIp8Mo'
SYNCED_REF = 'refs/sheet/synced'          # GitHub 網頁上看不到；git ls-remote origin 'refs/sheet/*' 可以查
DATA, COUNTERS = 'data/data.json', 'data/id_counters.json'
RETIRED, DISTRICTS = 'data/retired_ids.json', 'data/districts.json'
MAX_CHANGED = int(os.environ.get('MAX_CHANGED') or 300)    # 一次改超過這麼多家就停（2026 年平常最多 142 家）

CITY_CODE = {
    '臺北市': 'A', '新北市': 'B', '桃園市': 'C', '臺中市': 'D', '臺南市': 'E', '高雄市': 'F',
    '基隆市': 'G', '新竹市': 'H', '新竹縣': 'I', '苗栗縣': 'J', '彰化縣': 'K', '南投縣': 'L',
    '雲林縣': 'M', '嘉義市': 'N', '嘉義縣': 'O', '屏東縣': 'P', '宜蘭縣': 'Q', '花蓮縣': 'R',
    '臺東縣': 'S', '澎湖縣': 'T', '金門縣': 'U', '連江縣': 'V',
}
ID_RE = re.compile(r'[A-Z]\d{5}')


# ── 小工具 ────────────────────────────────────────────────────────────────
def text(v):
    return '' if v is None else str(v)


def norm(v):
    """比對用：全形轉半形、小寫、台→臺、去空白"""
    return re.sub(r'\s+', '', unicodedata.normalize('NFKC', text(v)).lower()).replace('台', '臺')


def strip_postal(addr):
    return re.sub(r'^\d{3,6}', '', text(addr)).strip()


def label(rows):
    """訊息用：A00012 某某拉麵、…（最多 8 家）"""
    names = [f'{text(r.get("ID")).strip()} {text(r.get("店名")).strip()}'.strip() or '（沒有店名）' for r in rows]
    return '、'.join(names[:8]) + (f'…共 {len(names)} 家' if len(names) > 8 else '')


def say(msg, kind='notice'):
    """訊息會列在 Actions 那次執行的首頁"""
    print(f'::{kind}::' + msg.replace('\r', ' ').replace('\n', ' '))


def stop(problems, title='店家同步停下來，什麼都沒寫'):
    """整輪停下。GitHub 會寄失敗通知"""
    for p in problems:
        say(p, f'error title={title}')
    sys.exit(1)


def load(path, default=None):
    if default is not None and not os.path.exists(path):
        return default
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def save(path, obj):
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)


def git(*args):
    r = subprocess.run(['git', *args], capture_output=True, encoding='utf-8')
    if r.returncode:
        stop([r.stderr.strip()], title=f'git {args[0]} 失敗')
    return r.stdout


def synced_rows():
    """上次同步時的 data.json；還沒有紀錄（第一次跑）回傳 None"""
    if not git('ls-remote', 'origin', SYNCED_REF):
        return None
    git('fetch', '--quiet', '--depth=1', 'origin', SYNCED_REF)
    return json.loads(git('show', f'FETCH_HEAD:{DATA}'))


def open_sheet(scope='https://www.googleapis.com/auth/spreadsheets'):
    import gspread
    from google.oauth2.service_account import Credentials
    key = json.loads(os.environ['SERVICE_ACCOUNT_KEY'])
    creds = Credentials.from_service_account_info(key, scopes=[scope])
    return gspread.authorize(creds).open_by_key(SPREADSHEET_ID).worksheet('總表csv')


def columns_of(*tables):
    """所有店家欄位的聯集，照出現的順序"""
    return list(dict.fromkeys(k for rows in tables for r in rows for k in r))


# ── 整理格式（原本寫在 sync-sheets.yml 裡，內容不變）──────────────────────────
def fix_date(val):
    """各種日期格式 → YYYY-MM-DD；認不得就原樣"""
    if not isinstance(val, str):
        return val
    v = val.strip()
    if not v or re.match(r'^\d{4}-\d{2}-\d{2}$', v):
        return v or val
    m = re.match(r'Date\((\d+),(\d+),(\d+)\)', v)             # gspread 舊格式，月份從 0 起算
    if m:
        return f'{m.group(1)}-{int(m.group(2)) + 1:02d}-{int(m.group(3)):02d}'
    m = re.match(r'\w{3} (\w{3} \d{1,2} \d{4})', v)           # Mon Oct 28 2024 08:00:00 GMT+0800
    if m:
        try:
            return datetime.datetime.strptime(m.group(1), '%b %d %Y').strftime('%Y-%m-%d')
        except ValueError:
            pass
    m = re.match(r'(\d{4})年(\d{1,2})月(\d{1,2})日', v) or re.match(r'(\d{4})/(\d{1,2})/(\d{1,2})$', v)
    if m:
        return f'{m.group(1)}-{int(m.group(2)):02d}-{int(m.group(3)):02d}'
    return val


def parse_month_only(value):
    """只知道年月的開幕日（2014-07、2014/7、2014.7、2014年7月）→ ('2014-07', 7)；其他回傳 None"""
    m = re.match(r'^(\d{4})(?:[-/.](\d{1,2})|年(\d{1,2})月)$', text(value).strip())
    mo = int(m.group(2) or m.group(3)) if m else 0
    return (f'{m.group(1)}-{mo:02d}', mo) if 1 <= mo <= 12 else None


def clean(rows, districts):
    """日期、開幕月份、自動歇業、去郵遞區號、從地址補縣市和鄉鎮市區"""
    today = datetime.date.today().isoformat()
    for row in rows:
        for k in ('開幕日', '歇業日'):
            if k in row:
                row[k] = fix_date(row[k])
        opened = text(row.get('開幕日')).strip()
        if re.match(r'^\d{4}-\d{2}-\d{2}$', opened):
            row['開幕月份'] = int(opened.split('-')[1])
        elif parse_month_only(opened):
            row['開幕日'], row['開幕月份'] = parse_month_only(opened)
        closed = text(row.get('歇業日')).strip()
        if re.match(r'^\d{4}-\d{2}-\d{2}$', closed) and today > closed and row.get('營業狀態') == '營業中':
            row['營業狀態'] = '已歇業'

        if text(row.get('地址')).strip():
            row['地址'] = strip_postal(row['地址'])
        addr = text(row.get('地址')).replace('台', '臺')
        found = next(((c, t) for c, towns in districts.items() if addr.startswith(c)
                      for t in towns if addr[len(c):].startswith(t)), ('', ''))
        for k, v in zip(('縣市', '鄉鎮市區'), found):
            if not text(row.get(k)).strip():
                row[k] = v
    return rows


# ── 比對 ──────────────────────────────────────────────────────────────────
def parse_sheet(values, columns):
    """總表的內容 → [{欄名: 文字}]，整列空白的不算。第一列（欄名）有問題就停"""
    header, body = [h.strip() for h in values[0]], values[1:]
    named = [h for h in header if h]
    twice = [h for h, n in collections.Counter(named).items() if n > 1]
    strange = [h for h in named if h not in columns]
    strange += [f'第 {i + 1} 欄（沒有欄名）' for i, h in enumerate(header) if not h and any(r[i].strip() for r in body)]
    if not {'ID', '店名'} <= set(named):
        stop(['總表第一列找不到「ID」和「店名」。第一列要是欄名，不小心刪掉的話到「檔案 → 版本記錄」還原'])
    if twice or strange:
        stop([f'總表的欄位不對：{"、".join(twice)} 重複' if twice else
              f'總表多了 data.json 沒有的欄位：{"、".join(strange)}。加欄位要從 data.json 加'])
    rows = [{h: c for h, c in zip(header, r) if h} for r in body]
    return [r for r in rows if any(c.strip() for c in r.values())]


def same_shop(shop, row):
    """沒有 ID 的列是不是這家店：同名，而且地址、縣市相同或還沒填"""
    return norm(shop['店名']) == norm(row['店名']) and all(
        not row.get(k, '').strip() or norm(strip_postal(row[k])) == norm(strip_postal(shop.get(k)))
        for k in ('地址', '縣市'))


Merged = collections.namedtuple('Merged', 'shops rest lost edited clash')


def merge(base, head, sheet, retired, districts):
    """shops ：head 的店套上總表改過的格子，順序照 head
    rest  ：總表上其他的列 [(接在哪個 ID 後面, 列)]：沒有 ID、重號、不認得的 ID
    lost  ：head 有、總表沒有的店
    edited：總表改過的 ID    clash：兩邊都改過同一格的說明"""
    H, B = {r['ID']: r for r in head}, {r['ID']: r for r in base or []}
    twins = {}
    for row in sheet:
        twins.setdefault(row['ID'].strip(), []).append(row)
    # 同一個 ID 有兩列時，店名沒變的那列才是本人
    mine = {i: next((r for r in rows if norm(r['店名']) == norm(H[i]['店名'])), rows[0])
            for i, rows in twins.items() if i in H}

    # 沒有 ID 的列，先認是不是 head 裡的店（剛發號、剛推上來，或 ID 被清掉）
    lost, guessed = [h for h in head if h['ID'] not in mine], set()
    for row in sheet:
        shop = next((h for h in lost if same_shop(h, row)), None) if not row['ID'].strip() else None
        if shop:
            mine[shop['ID']] = row
            guessed.add(shop['ID'])
            lost = [h for h in lost if h is not shop]

    owner = {id(row): i for i, row in mine.items()}
    rest, after = [], None
    for row in sheet:
        i = row['ID'].strip()
        if id(row) in owner:
            after = owner[id(row)]
        elif i in H or not (i in B or (i in retired and base is None)):
            rest.append((after, row))          # 其他：head 已經刪掉的店，從總表拿掉

    # 先整理成標準格式再比：日期寫法不同、多了郵遞區號這些不算有人改（Apps Script 重寫總表時會一次變幾百列）
    tidy = clean([dict(r) for r in mine.values()], districts)
    tidy = {i: {k: c[k] for k in r} for (i, r), c in zip(mine.items(), tidy)}

    shops, edited, clash = [], [], []
    for h in head:
        i, shop = h['ID'], dict(h)
        row, was = tidy.get(i, {}), B.get(i, {})
        for k in h:
            if base is None or k == 'ID' or k not in row or text(row[k]) in (text(h[k]), text(was.get(k))):
                continue
            if i in guessed and not text(row[k]).strip():
                continue                       # 沒有 ID 的列可能只打了店名，空白不代表要清空
            if text(h[k]) == text(was.get(k)):
                shop[k] = row[k]
            else:
                clash.append(f'{i} {h["店名"]} 的「{k}」：總表「{row[k]}」，改用「{text(h[k])}」')
        if shop != h:
            edited.append(i)
        shops.append(shop)
    return Merged(shops, rest, lost, edited, clash)


def weave(shops, rest):
    """把其他列插回總表上原來的位置"""
    behind = {}
    for after, row in rest:
        behind.setdefault(after, []).append(row)
    out = list(behind.get(None, []))
    for s in shops:
        out += [s] + behind.get(s['ID'], [])
    return out


# ── 檢查 ──────────────────────────────────────────────────────────────────
def bad_ids(rows):
    count = collections.Counter(text(r.get('ID')) for r in rows)
    return [r for r in rows if count[text(r.get('ID'))] > 1 or not ID_RE.fullmatch(text(r.get('ID')))]


def replaced(old, new):
    """同一個 ID 的店名和地址都換成不一樣的：很可能是把舊店的列拿來寫新店"""
    def unlike(k, ratio):
        a, b = norm(strip_postal(old.get(k))), norm(strip_postal(new.get(k)))
        return bool(a and b) and a not in b and b not in a and difflib.SequenceMatcher(None, a, b).ratio() < ratio
    return unlike('店名', 0.5) and unlike('地址', 1.1)


def problems(base, head, m, retired):
    H, B = {r['ID']: r for r in head}, {r['ID'] for r in base}
    with_id = [r for _, r in m.rest if r['ID'].strip()]
    twice = [r for r in with_id if r['ID'].strip() in H]
    gone = [r for r in with_id if r['ID'].strip() in retired]
    unknown = [r for r in with_id if r not in twice and r not in gone]
    lost = [r for r in m.lost if r['ID'] in B]
    noname = [r for r in m.shops if not text(r['店名']).strip()]
    swapped = [r for r in m.shops if r['ID'] in m.edited and replaced(H[r['ID']], r)]
    return [p for rows, p in (
        (twice, '總表有重複的 ID：{}。新店請把 ID 清空，同步時會發新號碼；同一家店就刪掉舊的那一列'),
        (gone, '總表用了已經作廢的 ID：{}。新店請把 ID 清空，同步時會發新號碼'),
        (unknown, '總表有不認得的 ID：{}。新店請把 ID 清空，同步時會發新號碼'),
        (lost, '這些店在總表不見了：{}。不是故意刪的話，到 Actions 手動跑 json_to_sheets 就會補回；要刪店請用工具箱'),
        (noname, '這些店的店名是空的：{}'),
        (swapped, '這些 ID 的店名和地址都換了：{}。換成另一家店的話，舊店改「已歇業」、新店另起一列；同一家店搬家改名請用工具箱改'),
        (m.edited if len(m.edited) > MAX_CHANGED else [],
         f'總表一次改了 {len(m.edited)} 家，超過 {MAX_CHANGED} 家。弄亂的話到「檔案 → 版本記錄」還原；'
         '確定沒錯就手動跑 sheets_to_json，把上限改大'),
    ) if rows for p in [p.format(label(rows)) if '{}' in p else p]]


# ── 兩個方向 ────────────────────────────────────────────────────────────────
def pull():
    head = load(DATA)
    base = synced_rows() or head
    retired, counters, districts = load(RETIRED, {}), load(COUNTERS, {}), load(DISTRICTS, {})
    if bad_ids(head):
        stop([f'data.json 的 ID 不對：{label(bad_ids(head))}'])
    values = open_sheet('https://www.googleapis.com/auth/spreadsheets.readonly').get_all_values()
    if not any(map(any, values)):
        stop(['總表是空的。到「檔案 → 版本記錄」還原，或到 Actions 手動跑 json_to_sheets 補回'])
    m = merge(base, head, parse_sheet(values, columns_of(head, base)), retired, districts)
    bad = problems(base, head, m, retired)
    if bad:
        stop(bad)
    shops = clean(m.shops, districts)

    # 發號：看得出縣市的新店接在該縣市用過的最大號後面（作廢的號碼也算用過）
    for i in filter(ID_RE.fullmatch, [s['ID'] for s in shops] + list(retired)):
        counters[i[0]] = max(counters.get(i[0], 0), int(i[1:]))
    new, drafts, columns = [], [], columns_of(head)
    for after, row in m.rest:
        shop = clean([{c: row.get(c, '') for c in columns}], districts)[0]
        city = (shop['縣市'].strip() or shop['地址'][:3]).replace('台', '臺')
        twin = any(norm(s.get('店名')) == norm(shop['店名']) and norm(s.get('地址')) == norm(shop['地址'])
                   and s.get('營業狀態') != '已歇業' for s in shops + [n for _, n in new])
        if not shop['店名'].strip() or city not in CITY_CODE or twin:
            drafts.append(row)
            continue
        letter = CITY_CODE[city]
        counters[letter] = counters.get(letter, 0) + 1
        shop['ID'] = f'{letter}{counters[letter]:05d}'
        new.append((after, shop))

    save(DATA, weave(shops, new))
    save(COUNTERS, dict(sorted(counters.items())))
    print(f'總表 → data.json：修改 {len(m.edited)} 家、新增 {len(new)} 家，共 {len(shops) + len(new)} 家')
    if new:
        say(f'新發的 ID：{label([n for _, n in new])}')
    if drafts:
        say(f'草稿 {len(drafts)} 列，留在總表、還沒發號（看不出縣市、沒有店名，或跟現有的店同名同地址）：{label(drafts)}')
    for c in m.clash:
        say(f'兩邊都改過 {c}')


def push():
    head = load(DATA)
    if not head or bad_ids(head):
        stop([f'data.json 的 ID 不對，總表不動：{label(bad_ids(head))}' if head else 'data.json 是空的，總表不動'])
    base, columns = synced_rows(), columns_of(head)
    ws = open_sheet()
    old = ws.get_all_values()
    sheet = parse_sheet(old, columns_of(head, base or [])) if any(map(any, old)) else []
    m = merge(base, head, sheet, load(RETIRED, {}), load(DISTRICTS, {}))
    new = [columns] + [[text(r.get(c)) for c in columns] for r in weave(m.shops, m.rest)]

    # 一次寫完、不先清空；舊內容比較長的部分用空白蓋掉。內容一樣就不寫
    high, wide = max(len(old), len(new)), max(len(r) for r in old + new)
    old, new = ([r + [''] * (wide - len(r)) for r in t + [[]] * (high - len(t))] for t in (old, new))
    if new == old:
        print('data.json → 總表：內容一樣，不用寫')
    else:
        if ws.row_count < high or ws.col_count < wide:
            ws.resize(rows=max(ws.row_count, high + 100), cols=max(ws.col_count, wide))
        ws.update(values=new, range_name='A1', value_input_option='RAW')
        print(f'data.json → 總表：寫入 {len(head)} 家；保留還沒同步的修改 {len(m.edited)} 家、其他列 {len(m.rest)} 列')
    for c in m.clash:
        say(f'兩邊都改過 {c}')
    git('push', '--quiet', '--force', 'origin', f'HEAD:{SYNCED_REF}')


if __name__ == '__main__':
    {'pull': pull, 'push': push}[sys.argv[1]]()
