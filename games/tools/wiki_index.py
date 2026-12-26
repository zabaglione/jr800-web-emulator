# SPDX-License-Identifier: MIT
"""Write the player-facing gallery, genre lists, and getting-started pages."""
import json
from html import escape


def title_image_path(ident):
    return f'docs/games/titles/{ident}.png'


def title_image_url(ident):
    # Title art is shared by every page and follows the current published game.
    return ('https://raw.githubusercontent.com/zabaglione/jr800-web-emulator/main/'
            + title_image_path(ident))


def video_section(root, ident, site):
    catalog = root / 'docs/games/videos/catalog.json'
    if not catalog.exists():
        return ''
    game = next((g for g in json.loads(catalog.read_text())['games'] if g['id'] == ident), None)
    if not game:
        return ''
    return (f'## プレイ動画\n\n'
            f'[プレイ動画を見る（{game["duration"]}秒・音声あり）]({site}videos/#{ident})\n\n'
            '通常速度で操作と演出を確認できます。再生・一時停止・シークは動画ページで操作できます。\n\n')


def write_index(root, games, genres, verified, site, repo):
    copy = json.loads((root / 'games/tools/gallery.json').read_text())
    if set(copy['games']) != {g['id'] for g in games}:
        raise ValueError('Every published game needs a gallery introduction')
    if set(copy['genres']) != {g['id'] for g in genres}:
        raise ValueError('Every genre needs a gallery introduction')
    wiki = root / 'docs/games/wiki'
    wiki.mkdir(parents=True, exist_ok=True)
    video_catalog = root / 'docs/games/videos/catalog.json'
    videos = ({g['id'] for g in json.loads(video_catalog.read_text())['games']}
              if video_catalog.exists() else set())

    def link(page):
        return f'{repo}/wiki/{page}'

    def genre_page(genre):
        return 'Genre-' + genre['id'].title()

    def actions(game):
        ident = game['id']
        start = (f'[プレイ]({site}?program={ident})' if ident in verified
                 else f'[ビルド可能なソース]({repo}/tree/main/games/{ident})')
        film = f' · [動画を見る]({site}videos/#{ident})' if ident in videos else ''
        return f'{start} · [遊び方を見る]({link(ident.upper())}){film}'

    def gallery(items):
        rows = ['| タイトル画面 | ゲーム・楽しみ方 |', '| --- | --- |']
        for game in sorted(items, key=lambda g: g['title']):
            ident, title = game['id'], game['title']
            page = link(ident.upper())
            picture = (f'[<img src="{title_image_url(ident)}" width="384" '
                       f'alt="{escape(title, quote=True)} のタイトル画面">]({page})')
            rows.append(f'| {picture} | **[{title}]({page})**<br>'
                        f'{copy["games"][ident]}<br>{actions(game)} |')
        return '\n'.join(rows) + '\n'

    home = (f'# JR-800 ゲームライブラリー\n\n'
            f'**実機ROMがなくても、内蔵の互換ROMで全{len(games)}本を遊べます。**\n'
            f'[ゲーム一覧]({site}games/)で作品を選ぶか、下の「プレイ」を押してください。液晶画面をクリックし、SPACEで開始します。\n'
            '保存済みの実機ROMがある場合はそちらを使います。BASICには実機ROMが必要です。\n\n'
            '## ジャンルから探す\n\n'
            '| ジャンル | 作品数 | こんな遊びが好きなら |\n| --- | ---: | --- |\n')
    for genre in genres:
        items = [g for g in games if g['genre'] == genre['id']]
        home += (f'| [{genre["title"]}]({link(genre_page(genre))}) | {len(items)} | '
                 f'{copy["genres"][genre["id"]]} |\n')
    home += (f'\n[タイトル順の全作品]({link("All-Games")}) · '
             f'[タイトル画面ギャラリー](#user-content-タイトル画面ギャラリー) · '
             f'[はじめて遊ぶ方へ・共通操作]({link("Controls")})\n\n'
             f'じっくり挑戦したい方には、[40面のパズルチャレンジ]({link("Puzzle-Challenges")})も。'
             '規定手数と追加目標を両立して、最高評価を狙えます。パスワードで続きから遊べます。\n\n'
             '## タイトル画面ギャラリー\n\n')
    if videos:
        home = home.replace('## ジャンルから探す',
            f'[{len(videos)}作品のプレイ動画]({site}videos/)も掲載しています。'
            '約30秒からの音声付き動画で、操作やゲームの雰囲気を確認できます。\n\n## ジャンルから探す', 1)
    for genre in genres:
        items = [g for g in games if g['genre'] == genre['id']]
        heading = f'{genre["title"]}（{len(items)}作品）'
        intro = copy['genres'][genre['id']]
        table = gallery(items)
        home += f'### [{heading}]({link(genre_page(genre))})\n\n{intro}\n\n{table}\n'
        (wiki / f'{genre_page(genre)}.md').write_text(
            f'# {heading}\n\n[ゲーム一覧へ]({repo}/wiki)\n\n{intro}\n\n{table}')
    home += (f'[ページ先頭へ](#user-content-jr-800-ゲームライブラリー) · '
             f'[共通操作と起動方法]({link("Controls")})\n\n'
             'ゲーム内の表示は英語です。互換ROMでの確認範囲は共通操作のページをご覧ください。'
             '実機での動作・音声は未確認です。\n')
    (wiki / 'Home.md').write_text(home)
    (root / 'docs/games/README.md').write_text(home)

    all_games = (f'# タイトル順の全作品\n\n[画像付きのゲーム一覧へ]({repo}/wiki)\n\n'
                 f'{len(games)}本をタイトル順に並べています。実機ROMがなくても「プレイ」から互換ROMで遊べます。\n\n'
                 '| ゲーム | ジャンル | 楽しみ方・起動 |\n| --- | --- | --- |\n')
    by_genre = {genre['id']: genre for genre in genres}
    for game in sorted(games, key=lambda g: g['title']):
        genre = by_genre[game['genre']]
        all_games += (f'| [{game["title"]}]({link(game["id"].upper())}) | '
                      f'[{genre["title"]}]({link(genre_page(genre))}) | '
                      f'{copy["games"][game["id"]]}<br>{actions(game)} |\n')
    (wiki / 'All-Games.md').write_text(all_games)

    controls = (f'# はじめて遊ぶ方へ・共通操作\n\n[ゲーム一覧へ]({repo}/wiki)\n\n'
                '## プレイを始める\n\n'
                f'1. [ゲーム一覧]({site}games/)で作品を選びます。実機ROMがなくても遊べます。\n'
                '2. 保存済みの実機ROMがあればそれを使い、なければ機械語専用の互換ROMで自動起動します。'
                '保存済みでも、ゲームのURLの末尾に `&rom=builtin` を付ければ互換ROMで遊べます。\n'
                '3. **画面をマウスでクリックしてください。** 音声とキーボード操作が有効になります。\n'
                '4. SPACEで開始します。難易度やステージの選択は方向キーとSPACEで操作します。\n\n'
                '画面下の仮想キーも使えます。作品ごとの操作やルールは「遊び方を見る」に掲載しています。\n\n')
    controls += (root / 'games/tools/manual-common.md').read_text()
    controls += (f'\n## ソースからビルドする\n\n'
                 f'[ビルド可能なソースと開発手順]({repo}/tree/main/games)を参照してください。\n')
    (wiki / 'Controls.md').write_text(controls)

    sidebar = (f'[画像付きのゲーム一覧]({repo}/wiki)\n\n'
               f'[タイトル順の全作品]({link("All-Games")})\n\n'
               f'[はじめて遊ぶ方へ]({link("Controls")})\n\n')
    if videos:
        sidebar += f'[プレイ動画ギャラリー]({site}videos/)\n\n'
    for genre in genres:
        count = sum(g['genre'] == genre['id'] for g in games)
        sidebar += f'- [{genre["title"]} ({count})]({link(genre_page(genre))})\n'
    sidebar += f'\n[パズルチャレンジ・パスワード]({link("Puzzle-Challenges")})\n'
    (wiki / '_Sidebar.md').write_text(sidebar)
