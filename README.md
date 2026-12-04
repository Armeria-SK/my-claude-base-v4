# my-claude-base v4

Claude Code 用の作業場（ハーネス）です。v3 から「指示は短く、例外なしの決まりは機械で止め、動いた証拠は GitHub の CI に置く」方針で作り直しました。独自エージェントは置かず、モデルに任せます。

## はじめかた
```bash
claude        # このフォルダで起動
```
- 構成の検査: `node .claude/scripts/validate.mjs`（`VERDICT: PASS` が正常）
- 全テスト: `node --test ".claude/hooks/lib/*.test.js" ".claude/scripts/*.test.mjs"`
- 同じ 2 つを GitHub Actions（[.github/workflows/ci.yml](.github/workflows/ci.yml)）が PR ごとに実行します。

## 置き場所
| 場所 | 中身 | GitHub |
|---|---|---|
| `dev/<製品名>/` | 製品。それぞれ独立した git リポジトリ | 製品ごとのリポジトリへ |
| `dev/<製品名>/kanban/` | その製品の計画・仕様・調査・残作業 | 上げない（ローカルで履歴管理） |
| `plans/` | 作業場そのものの資料（このハーネスの計画など） | 上げない（ローカルで履歴管理） |
| `tasks/` | セッションの記録と `todo.md` | 上げない |
| `tmp/<議題>/` | 一時作業。終わったら消す | 上げない |

`plans/` と各 `kanban/` は、フォルダごとに独立したローカル専用の git リポジトリです（ブランチ名 `local`、リモートなし、push は必ず拒否）。

```bash
node .claude/scripts/docs-repo.mjs init dev/<製品名>/kanban   # 作る
node .claude/scripts/docs-repo.mjs save plans                 # 変更を履歴に残す
node .claude/scripts/docs-repo.mjs status                     # 全フォルダの状態
```

資料は議題に合うフォルダをその都度作って入れ、古くなったら直す・`_archive/` へ移す・消す、までを Claude が言われなくても行います（決まりは [CLAUDE.md](CLAUDE.md)）。

## コマンド
- `/kanban [製品名]` — kanban の残作業（`- [ ] …` の行）を 1 枚のページにまとめて内蔵ブラウザで開きます。やる作業と「どこまで進めるか」を選び、コピーしてセッションに貼り付けると、その内容で作業が始まります。
- `/save-session` — 区切りでレポートを残し、資料の手入れと積み残しの整理をします。
- `/resume-session` — 記録と git を突き合わせて再開します。
- `/auto-merge on|off|status` — 持ち主だけが入れられる切り替え。オンの間、CI が通った製品の PR を自動でマージします（CI が無い製品は対象外。この作業場の PR も対象外）。
- `/env-copy on|off|status` — 持ち主だけが入れられる切り替え。製品の `.env` を worktree にコピーしてよいか。

## スキル
`chatgpt-image-gen`（ブラウザで ChatGPT に画像を作らせ、点検・修正・保存まで）/ `imagegen-frontend-web`（サイト用の参考画像のディレクション）/ `image-to-code`（参考画像を作ってから忠実に実装）

## 機械で止めるもの（hooks）
- 破壊的な git 操作、作業場の外や資料フォルダのファイル削除
- `main` への直接コミットと `gh pr merge`
- 秘密情報の読み取り、コミットへの秘密・デバッグ出力の混入、`--no-verify`
- `tmp/worktrees/` 以外への worktree 作成
- OS の一時フォルダやセッション用スクラッチパッドへの書き込み（一時作業は `tmp/` で行う）
- 切り替えファイル（`/auto-merge` `/env-copy`）を持ち主以外が書くこと
- 日本語以外で返信が終わること（言い直させます）
- 補助エージェントを Fable で動かすこと（持ち主に許可を求める画面が出ます。下の「モデルの扱い」）

このほか、セッション開始時に「作業場のルート・切り替えの状態・やりかけ・直近のレポート・資料フォルダの概況・`tmp/` の残り物」を自動で読み込みます。

## モデルの扱い
- 会話そのもののモデルは持ち主が選びます（この作業場の既定は Opus）。
- 補助エージェント（サブエージェント・ワークフローのエージェント）は、会話が Fable で動いていても既定で Opus になります（`settings.json` の `CLAUDE_CODE_SUBAGENT_MODEL`）。
- 補助エージェントに Fable を指定する・Fable の会話を分身（fork）させる・ワークフローの中で Fable を指定する、のどれかをしようとすると、実行前に持ち主へ許可を求めます（`ask-before-fable.js` と `permissions.ask`）。

## 権限の扱い
`settings.json` では権限モードを固定していません。hooks と deny ルールは権限モードに関係なく働きます。確認ダイアログを減らしたい場合は、ご自身で `defaultMode` を選んでください。
