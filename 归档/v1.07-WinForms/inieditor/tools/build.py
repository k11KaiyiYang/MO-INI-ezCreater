# -*- coding: utf-8 -*-
"""构建《心灵终结 INI 快速编辑器》。

用法（在 D:\\<游戏根目录> 下）：
    python iniviewer/inieditor/tools/build.py
    python iniviewer/inieditor/tools/build.py --selftest-only
    python iniviewer/inieditor/tools/build.py --run-selftest
"""
import os
import subprocess
import sys

PROJ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))     # iniviewer/inieditor
ROOT = os.path.dirname(os.path.dirname(PROJ))                          # <游戏根目录>
CSC = os.path.join(os.environ.get('WINDIR', r'C:\Windows'),
                   'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
GEN = os.path.join(PROJ, 'gen')
SRC = os.path.join(PROJ, 'src')
BUILD = os.path.join(PROJ, 'build')
GUI_OUT = os.path.join(ROOT, 'iniviewer', 'INI快速编辑器.exe')
TEST_OUT = os.path.join(BUILD, 'selftest.exe')
LOG = os.path.join(BUILD, 'selftest_log.txt')

CORE_FILES = ['IniDocument.cs', 'Backup.cs', 'Knowledge.cs', 'CloneEngine.cs',
              'ReferenceIndex.cs', 'LiveSections.cs', 'AppState.cs', 'SelfTest.cs']
META_FILES = ['AssemblyInfo.cs']
TEST_ENTRY = ['SelfTestEntry.cs']
UI_FILES = ['Program.cs',
            os.path.join('ui', 'ListViewEx.cs'),
            os.path.join('ui', 'FormStateHelper.cs'),
            os.path.join('ui', 'ImportIniForm.cs'),
            os.path.join('ui', 'MainForm.cs'),
            os.path.join('ui', 'CloneForm.cs'),
            os.path.join('ui', 'SettingsForm.cs'),
            os.path.join('ui', 'CreatedForm.cs'),
            os.path.join('ui', 'FieldDocForm.cs'),
            os.path.join('ui', 'FieldDocManagerForm.cs')]


def find_csc():
    if os.path.isfile(CSC):
        return CSC
    for base in (r'C:\Windows\Microsoft.NET\Framework64', r'C:\Windows\Microsoft.NET\Framework',
                 r'C:\Windows\Microsoft.NET\Framework\\'):
        p = os.path.join(base, 'v4.0.30319', 'csc.exe')
        if os.path.isfile(p):
            return p
    return None


def run(args, cwd=None):
    print('> ' + ' '.join(args))
    p = subprocess.Popen(args, cwd=cwd or ROOT, stdout=subprocess.PIPE,
                         stderr=subprocess.STDOUT)
    out = p.communicate()[0].decode('utf-8', 'replace')
    if out.strip():
        print(out)
    return p.returncode


def check(files, label):
    missing = [f for f in files if not os.path.isfile(os.path.join(SRC, f))]
    if missing:
        print('[缺少] %s 源文件: %s' % (label, ', '.join(missing)))
        return False
    return True


def main():
    os.makedirs(BUILD, exist_ok=True)
    csc = find_csc()
    if not csc:
        print('找不到 csc.exe（.NET Framework 4.x 编译器）')
        return 2
    argv = sys.argv[1:]
    only_test = '--selftest-only' in argv
    run_test = '--run-selftest' in argv

    common = ['/nologo', '/codepage:65001', '/warn:4', '/langversion:5']
    refs = ['/r:System.dll', '/r:System.Core.dll']
    ok = True

    def res_args():
        args = []
        for f in ('sections.tsv', 'fields.tsv'):
            p = os.path.join(GEN, f)
            if os.path.isfile(p):
                args.append('/resource:%s,%s' % (p, f))
            else:
                print('[警告] 缺少知识库数据 %s，程序将无法搜索（先运行 tools/extract_kb.py）' % p)
        return args

    # ---------- 1) console 自测程序 ----------
    if check(CORE_FILES + TEST_ENTRY + META_FILES, 'selftest'):
        files = [os.path.join(SRC, f) for f in CORE_FILES + TEST_ENTRY + META_FILES]
        rc = run([csc] + common + ['/target:exe', '/out:' + TEST_OUT] + refs +
                 res_args() + files)
        ok = (rc == 0) and ok
        if rc == 0:
            print('[OK] 自测程序: ' + TEST_OUT)
    else:
        ok = False

    if only_test:
        return 0 if ok else 1

    # ---------- 2) GUI ----------
    if not check(CORE_FILES + UI_FILES + META_FILES, 'gui'):
        return 1
    res = res_args()
    files = [os.path.join(SRC, f) for f in CORE_FILES + META_FILES] + \
            [os.path.join(SRC, f) for f in UI_FILES]
    rc = run([csc] + common + ['/target:winexe', '/out:' + GUI_OUT] + refs +
             ['/r:System.Drawing.dll', '/r:System.Windows.Forms.dll'] + res + files)
    ok = (rc == 0) and ok
    if rc == 0:
        print('[OK] 主程序: ' + GUI_OUT)
        print('     exe 大小: %.1f KB' % (os.path.getsize(GUI_OUT) / 1024.0))

    # ---------- 3) 可选：v2 功能验收小工具 tests/uitest.cs ----------
    uitest_src = os.path.join(PROJ, 'tests', 'uitest.cs')
    if '--uitest' in argv and os.path.isfile(uitest_src):
        ui_test_out = os.path.join(BUILD, 'uitest.exe')
        files = [uitest_src] + [os.path.join(SRC, f) for f in CORE_FILES] + \
                [os.path.join(SRC, 'ui', 'CreatedForm.cs')]
        rc = run([csc] + common + ['/target:exe', '/out:' + ui_test_out] + refs +
                 ['/r:System.Drawing.dll', '/r:System.Windows.Forms.dll'] + res_args() + files)
        ok = (rc == 0) and ok
        if rc == 0:
            print('[OK] 功能验收小工具: ' + ui_test_out)

    # ---------- 4) 可选：跑自测 ----------
    if run_test and os.path.isfile(TEST_OUT):
        print('-' * 60)
        rc = run([TEST_OUT])
        print('自测退出码:', rc)
        if os.path.isfile(LOG):
            print(open(LOG, encoding='utf-8', errors='replace').read()[-3000:])
        ok = (rc == 0) and ok
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
