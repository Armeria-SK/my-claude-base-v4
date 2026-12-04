---
description: CI が通った製品の PR を、持ち主を待たずにマージしてよいかの切り替え（オンにできるのはオーナー本人だけ）
disable-model-invocation: true
---

# Auto merge - 製品の PR を自動でマージしてよいかの切り替え

製品（`dev/<product>/`）の PR は、CI が通ったものだけ自動でマージします。CI のない製品の PR と、このハーネスそのものの PR は、これまでどおり持ち主がマージします。

## Usage
```
/auto-merge            # 今の状態を表示（/auto-merge status と同じ）
/auto-merge on         # 製品の PR の自動マージを許可する
/auto-merge off        # 持ち主がすべてマージする形に戻す
```

## Process
1. 引数（`$ARGUMENTS`）が `on` のとき: **自分では何もしない。スイッチのファイルを書かない・作らない。**
   - オーナーが入力欄に `/auto-merge on` とそのまま打った場合は、`owner-mode-on.js` フック（UserPromptExpansion）がすでに `.claude/auto-merge.json`（git 管理外）に `{ "enabled": true }` を書いている。`node "<ルート>/.claude/scripts/auto-merge.mjs" status` を 1 回実行して、オンになったことを伝えるだけにする。
   - status がオフのままなら、そのことをオーナーに伝えて、もう一度自分で `/auto-merge on` と打ってもらう。**フック（`owner-mode-on.js`）を自分で動かすことは絶対にしない**（それはオーナーの代わりにスイッチを入れることになる）。
2. 引数が `off` / `status` / なしのとき: `node "<ハーネスのルート>/.claude/scripts/auto-merge.mjs" <off|status>` を 1 回実行する（引数なしは `status`）。
   - **必ず絶対パスで呼ぶ**。相対パスで呼ぶと、worktree の中にいるときに worktree 側のファイルを触ってしまう。
3. 出力をそのまま平易な日本語で伝える: 今オンかオフか。`off` はファイルを消すだけ。
   - ファイルが壊れていると、スイッチはオフ扱いになり、出力に理由が出る。オーナーが `/auto-merge on` と打って書き直すか、`off` で消す。
4. スイッチは `/auto-merge off` まで残る（セッションをまたいでも自動では切れない）。
5. エージェントはこのファイルにも `.claude/env-copy.json` にも直接触れない（`block-mode-file-write.js` が、名前を含むコマンドと Write / Edit を止める）。ただし文字列で照合しているだけなので、実行時に名前を組み立てるような書き方までは止められない。

## オンの間のマージのしかた
`<ルート>` はこのハーネスのルートの絶対パス、`<製品の絶対パス>` は `<ルート>/dev/<product>`。マージしてよいかは自分で決めず、スクリプトの結果に従う。

1. 対象は製品（`dev/<product>/`）の PR だけ。このハーネスそのものの PR は、オンでも持ち主がマージする。
2. セキュリティ・認証・支払い・データの削除や移行・デプロイに関わる変更は、CI が通っていても自動ではマージしない。持ち主に任せる。
3. 条件は CI。PR の先頭のコミットにチェックがあり、すべて終わっていて、失敗が 1 つもなく、成功が 1 つ以上あること。リポジトリに CI がなければ自動ではマージせず、持ち主がマージする。
4. まず確かめる: `node "<ルート>/.claude/scripts/auto-merge.mjs" check <product> <PR#>`。結果を表示するだけで、何もマージしない。通らないときは、理由がすべて `REFUSED:` の行に出る。
5. 通ったらマージする: `node "<ルート>/.claude/scripts/auto-merge.mjs" merge <product> <PR#> <head-sha>`。`<head-sha>` には、通った check の `head:` の行にある 40 文字をそのまま使う。`gh pr merge` は使わない。`gh api` やアプリのツールでのマージもしない。
6. チェックがまだ動いているときは、何度も調べ直さない。`gh pr checks <PR#> --watch`（製品のフォルダで実行するか、`--repo <owner>/<repo>` を付ける）をバックグラウンドで 1 回動かして終わるのを待つか、あとで戻ってくる。終わったら 4 からやり直す。
7. CI が失敗したときは、失敗したログを読み、同じブランチで直して push し、新しい先頭のコミットのチェックを待つ。チェックを消したり弱めたりして通すことはしない。直しても通らないことが 3 回続いたら、止めてオーナーに聞く。
8. マージできたら、手元の main を最新にする: `git -C <製品の絶対パス> fetch origin` のあと `git -C <製品の絶対パス> merge --ff-only origin/main`（製品のフォルダが main ブランチにいるときだけ。既定のブランチが master なら `origin/master`）。main を守るフックが通すのはこの形だけ（足してよい印は `-q` のみ。`git pull`、他の印、`2>&1` などの出力の付け替えを足すと止められる）。worktree を使っていたら、その worktree を削除する。
