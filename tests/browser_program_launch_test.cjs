// SPDX-License-Identifier: MIT
// Exercises the deployed product through its ordinary UI. ROM bytes stay local.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {createServer}=require('node:http');
const {chromium}=require('playwright');
(async()=>{
 const site=path.resolve(process.argv[2]),requests=[],errors=[];
 const server=createServer(async(req,res)=>{const pathname=new URL(req.url,'http://localhost').pathname;const f=path.resolve(site,'.'+pathname.replace(/^\/jr800\//,'/'));try{assert.ok(f.startsWith(site+path.sep)||f===site);const target=pathname.endsWith('/')?path.join(f,'index.html'):f;const b=await fs.readFile(target);res.setHeader('Content-Type',{'.html':'text/html','.mjs':'text/javascript','.wasm':'application/wasm','.json':'application/json','.css':'text/css','.png':'image/png'}[path.extname(target)]??'application/octet-stream');res.end(b);}catch{res.writeHead(404);res.end();}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const url=process.env.JR800_GAME_SITE_URL??`http://127.0.0.1:${server.address().port}/jr800/`;
 const catalog=JSON.parse(await fs.readFile('games/catalog.json','utf8'));
 const output=path.resolve('build/game-browser',process.env.JR800_GAME_SITE_URL?'public':'local');await fs.mkdir(output,{recursive:true});
 let browser;
 try{
  browser=await chromium.launch({channel:'chrome',headless:true});
  const context=await browser.newContext({locale:'en-US'});
  await context.addInitScript(()=>{
   window.audioTest={contexts:[],started:0};const Original=window.AudioContext;
   if(Original)window.AudioContext=class extends Original{constructor(options){super(options);window.audioTest.contexts.push(this);}createBufferSource(){const node=super.createBufferSource(),start=node.start.bind(node);node.start=(...args)=>{window.audioTest.started++;return start(...args);};return node;}};
  });
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept());page.on('request',r=>requests.push({url:r.url(),method:r.method()}));
  const rememberRom=async()=>{
   await page.goto(url);
   await page.waitForFunction(()=>document.querySelector('#status').dataset.tone==='ready');
   const synthetic=Buffer.alloc(32768,1);synthetic.set([0x20,0xfe]);synthetic[32766]=0x80;synthetic[32767]=0;
   await page.locator('#browser-calendar-startup').uncheck();
   await page.locator('#jr8rom-file').setInputFiles(process.env.JR800_GAME_ROM??
    {name:'fixture.rom',mimeType:'application/octet-stream',buffer:synthetic});
   await page.locator('#boot-basic').click();
   await page.waitForFunction(()=>document.querySelector('#saved-rom-status').textContent.includes('Remembered ROM:'));
  };
  const builtin=!process.env.JR800_GAME_ROM;
  if(!builtin)await rememberRom();
  const screen=()=>page.locator('#lcd-panel').screenshot();
  await page.goto(url);
  await page.locator('.game-intro').waitFor({state:'visible'});
  assert.match(await page.locator('.game-intro').textContent(),/built-in ROM/);
  await page.locator('.game-access a').click();
  assert.equal(page.url(),url+'games/');
  const cards=page.locator('.grid a');
  assert.deepEqual((await cards.evaluateAll(links=>links.map(a=>a.href))).sort(),
   catalog.programs.map(p=>url+'?program='+p.id).sort());
  await page.locator('#language-toggle').click();
  assert.match(await page.locator('main strong').textContent(),/互換ROM/);
  // The language selector may be ready before remote title images finish.
  await page.waitForLoadState('load');
  const images=page.locator('.grid img');
  assert.equal(await images.count(),catalog.programs.length);
  assert.deepEqual(await images.evaluateAll(nodes=>nodes.filter(img=>!img.complete||!img.naturalWidth).map(img=>img.src)),[]);
  await page.locator('.grid a[href="../?program=box-shift"]').click();
  await page.waitForFunction(()=>document.querySelector('#status').dataset.tone==='running');
  for(const program of catalog.programs){
   console.log(program.id);
   if(page.url()!==url+'?program='+program.id)await page.goto(url+'?program='+program.id);
   await page.waitForFunction(()=>document.querySelector('#status').dataset.tone==='running');
   await page.waitForFunction(()=>Number(document.querySelector('#cycles').textContent)>600000).catch(async e=>{throw new Error(JSON.stringify({program:program.id,url:page.url(),status:await page.locator('#status').textContent(),cycles:await page.locator('#cycles').textContent(),launch:await page.locator('#program-launch-status').textContent(),saved:await page.locator('#saved-rom-status').textContent(),errors})+' '+e.message);});
   assert.ok((await page.locator('#program-launch-status').textContent()).includes(program.title));
   assert.match(await page.locator('#program-launch-status').textContent(),builtin?/Built-in ROM/:/Local ROM/);
   if(builtin){
    assert.match(await page.locator('#saved-rom-status').textContent(),/No ROM remembered/);
    assert.equal(await page.locator('#jr8rom-file').inputValue(),'');
    for(const key of ['letter-w','letter-a','letter-s','letter-d','keypad-8']){
     assert.equal(await page.locator('[data-jr800-key="'+key+'"] [data-key-legend]').textContent(),key.at(-1).toUpperCase());
    }
   }
   // POLY DEFENDER draws a rotating model between the two title rows and footer.
   const rotating=program.id==='poly-defender';
   // The gallery is an independent pixel reference even for compressed titles.
   const image=await fs.readFile(`docs/games/titles/${program.id}.png`);
   const art=await page.evaluate(async data=>{
    const img=new Image();img.src='data:image/png;base64,'+data;await img.decode();
    const c=document.createElement('canvas');c.width=192;c.height=64;
    const g=c.getContext('2d');g.imageSmoothingEnabled=false;g.drawImage(img,0,0,192,64);
    const pixels=g.getImageData(0,0,192,64).data;
    return Array.from({length:12288},(_,i)=>pixels[i*4]<120?1:0);
   },image.toString('base64'));
   const dots=await page.locator('#lcd-panel').evaluate(canvas=>{const {width:w,height:h}=canvas,data=canvas.getContext('2d').getImageData(0,0,w,h).data;return Array.from({length:12288},(_,i)=>data[(Math.floor((Math.floor(i/192)+.5)*h/64)*w+Math.floor((i%192+.5)*w/192))*4]<120?1:0);});
   const fixed=(_,i)=>!rotating||i<192*16||i>=192*56;
   assert.deepEqual(dots.filter(fixed),art.filter(fixed),`${program.id} automatic title pixels`);
   await fs.writeFile(path.join(output,program.id+'-title.png'),await screen());
   const activationHint=page.locator('#screen-activation-hint');
   assert.equal(await activationHint.isVisible(),true,`${program.id} initial activation hint`);
   if(program.id==='box-shift'){
    await page.locator('#language-toggle').click();
    assert.match(await page.locator('#program-launch-status').textContent(),builtin?/互換ROM/:/実機ROM/);
    assert.equal(await page.locator('.game-intro').isVisible(),false);
    assert.equal(await activationHint.textContent(),'画面をマウスでクリックしてください');
    assert.equal(await activationHint.isVisible(),true,'Focused UI button keeps keyboard activation hint visible');
    await page.locator('#lcd-panel-card').screenshot({path:path.join(output,'screen-activation-hint-ja.png')});
    await page.locator('#language-toggle').click();
   }
   await page.locator('#lcd-panel').click();
   await page.waitForFunction(()=>document.querySelector('#screen-activation-hint').hidden);
   assert.equal(await page.evaluate(()=>document.activeElement.id),'lcd-panel');
   await page.keyboard.down('Space');await page.waitForTimeout(80);await page.keyboard.up('Space');
   await page.waitForFunction(({art,rotating})=>{const c=document.querySelector('#lcd-panel'),p=c.getContext('2d').getImageData(0,0,c.width,c.height).data;for(let y=0;y<(rotating?16:64);y++)for(let x=0;x<192;x++){const ink=p[(Math.floor((y+.5)*c.height/64)*c.width+Math.floor((x+.5)*c.width/192))*4]<120;if(ink!==Boolean(art[y*192+x]))return true;}return false;},{art,rotating});
   await page.waitForTimeout(180);
   const button=page.locator('[data-jr800-key="space"]');await button.scrollIntoViewIfNeeded();await button.click({delay:140});
   await page.waitForFunction(()=>{const c=document.querySelector('#lcd-panel'),p=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let n=0;for(let y=0;y<8;y++)for(let x=0;x<192;x++)if(p[(Math.floor((y+.5)*c.height/64)*c.width+Math.floor((x+.5)*c.width/192))*4]<120)n++;return n>20;});
   await page.waitForFunction(()=>window.audioTest.contexts.some(c=>c.state==='running')&&window.audioTest.started>0);
   await fs.writeFile(path.join(output,program.id+'-play.png'),await screen());
   if(builtin){
    await page.locator('[data-jr800-key="break"]').click({delay:100});
    await page.locator('#restart-program').waitFor({state:'visible',timeout:5000});
    assert.equal(await page.locator('#status').textContent(),'Program ended');
    if(program.id==='box-shift'){
     await page.locator('#lcd-panel-card').screenshot({path:path.join(output,'program-ended.png')});
     await page.locator('#restart-program').click();
     await page.waitForFunction(()=>document.querySelector('#status').textContent==='Program running'&&Number(document.querySelector('#cycles').textContent)>600000);
     assert.equal(await page.locator('#program-ended').isVisible(),false);
     assert.equal(await page.evaluate(()=>document.activeElement.id),'lcd-panel');
    }
   }
  }
  await page.reload();await page.waitForFunction(()=>document.querySelector('#status').dataset.tone==='running');
  await page.goto(url);await page.waitForFunction(()=>document.querySelector('#status').dataset.tone==='ready');assert.equal(await page.locator('#cycles').textContent(),'0','Ordinary visit does not auto-boot');
  if(builtin){
   assert.match(await page.locator('#saved-rom-status').textContent(),/No ROM remembered/);
   await page.locator('#load-builtin').click();
   await page.locator('#hardware-program-file').setInputFiles(path.resolve('build/games/box-shift/box-shift.j8a'));
   await page.locator('#load-program').click();
   await page.waitForFunction(()=>document.querySelector('#status').textContent==='Program running'&&Number(document.querySelector('#cycles').textContent)>600000);
   await page.locator('[data-jr800-key="break"]').click({delay:100});
   await page.locator('#program-ended').waitFor({state:'visible',timeout:5000});
   assert.equal(await page.locator('#restart-program').isVisible(),false);
   await rememberRom();
  }
  for(const [suffix,source] of [['', 'Local ROM'],['&rom=builtin','Built-in ROM'],['','Local ROM']]){
   await page.goto(url+'?program=box-shift'+suffix);
   await page.waitForFunction(()=>Number(document.querySelector('#cycles').textContent)>600000);
   assert.ok((await page.locator('#program-launch-status').textContent()).includes(source));
   assert.match(await page.locator('#saved-rom-status').textContent(),/Remembered ROM:/);
   assert.equal(await page.locator('.virtual-key-glyph').count()>0,source==='Local ROM');
  }
  await page.goto(url+'?program=missing');await page.waitForFunction(()=>document.querySelector('#status').dataset.tone==='error');assert.match(await page.locator('#program-launch-status').textContent(),/Unknown program ID/);
  await page.route('**/box-shift.j8a',r=>r.fulfill({body:Buffer.of(1,2,3)}));
  await page.goto(url+'?program=box-shift');await page.waitForFunction(()=>document.querySelector('#status').dataset.tone==='error');assert.match(await page.locator('#program-launch-status').textContent(),/integrity/);
  assert.deepEqual(errors,[]);assert.ok(requests.every(r=>r.method==='GET'));assert.ok(!requests.some(r=>/\.(rom|j8r)(\?|$)/.test(r.url)));
  const result={passed:true,siteUrl:url,programs:catalog.programs.map(p=>p.id),ownerRom:Boolean(process.env.JR800_GAME_ROM),gameLibrary:true,firstRomSetup:true,savedRomLaunch:true,builtin,breakAndRestart:builtin,manualProgram:builtin,savedRomPreserved:true,titlePixels:true,physicalKeys:true,virtualKeys:true,audioScheduled:true,activationHint:true,japaneseActivationHint:true,screenFocus:true,reload:true,ordinaryVisit:true,unknownId:true,integrityFailure:true,romStaysLocal:true};
  await fs.writeFile(path.join(output,'verification.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result));
 }finally{await browser?.close();await new Promise(r=>server.close(r));}
})().catch(e=>{console.error(e);process.exitCode=1;});
