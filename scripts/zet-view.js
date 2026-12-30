import fs from 'node:fs';
// The text and timestamps below annotate this particular capture.
const name = 'results/zet-1798529429524';
const report = JSON.parse(fs.readFileSync(name + '-summary.json'));
const { frames } = JSON.parse(fs.readFileSync(name + '.json'));
const percents = new Map(report.events.flatMap((e) => e.partial.map((o) => [o.pts, o.pct])));
const samples = frames.map((f) => [
  Math.round(f.start),
  f.phase,
  f.baseline,
  f.state,
  percents.get(Math.round(f.start * 1000) / 1000) ?? null,
  f.partial?.support ?? null,
]);
const json = JSON.stringify(samples).replaceAll('<', '\\u003c');
const num = (n) => (n / 1000).toFixed(3).replace('.', ',');
const summary = report.afterPreparation;
const rows = Object.entries({ hand: 'Перекрытие рукой', edge: 'Выход за край' })
  .map(([key, title]) => {
    const p = report.phases[key];
    return (
      '<tr><th>' +
      title +
      '</th><td>' +
      p.frames +
      '</td><td>' +
      p.extraObservations +
      '</td><td>' +
      p.baseline.losses +
      ' → ' +
      p.experiment.losses +
      '</td><td>' +
      num(p.baseline.longestHoldMs) +
      ' → ' +
      num(p.experiment.longestHoldMs) +
      ' с</td></tr>'
    );
  })
  .join('');
console.log(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>AR-Robo · ZET · 29.12.2026</title>
<style>
*{box-sizing:border-box}body{margin:0 auto;padding:clamp(16px,5vw,68px);max-width:1120px;font:16px/1.5 system-ui,sans-serif;background:#f6f5f0;color:#1b292e}header{font:13px monospace;letter-spacing:1px;padding-bottom:18px;border-bottom:1px solid #ccd1cd}h1{font-size:clamp(29px,4.7vw,50px);line-height:1.04;letter-spacing:-.05em;margin:28px 0 16px}h2{font-size:21px;letter-spacing:-.035em;margin-top:30px}p{max-width:78ch}strong{color:#006e60}section{border-top:1px solid #d5dad6;margin-top:30px}.scroll{overflow:auto}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums;white-space:nowrap}th,td{text-align:right;padding:10px 12px;border-bottom:1px solid #d5dad6}th:first-child{text-align:left;padding-left:0}thead{color:#536267;font-size:13px}small,.hint{color:#526068;font-size:14px}button{background:white;border:1px solid #ced5d2;border-radius:8px;padding:8px 12px;font:inherit;cursor:pointer;margin:4px 4px 0 0;color:inherit}button[aria-pressed=true]{color:white;background:#153736}#key{display:flex;flex-wrap:wrap;gap:12px;margin:18px 0;font-size:13px}i{display:inline-block;width:11px;height:11px;border-radius:3px;margin-right:4px}svg{display:block;width:100%;height:28px;border-radius:5px;background:#d9dfdf;cursor:crosshair;margin:4px 0 12px}input{width:100%;margin:0;accent-color:#1b3d42}.times{display:flex;justify-content:space-between;font:12px monospace}output{display:block;padding:13px;background:white;border-radius:8px;font-size:14px;min-height:48px;margin-top:14px}a{color:#00675a;text-underline-offset:3px}li{margin:8px 0}
</style><header>AR-ROBO &nbsp; / &nbsp; ZET USB WEBCAM &nbsp; / &nbsp; 29.12.2026</header>
<h1>Удержание частично видимой метки</h1>
<p>На этапе выхода за край трекер сохранил <strong>две дополнительные серии</strong>. При перекрытии рукой число потерь осталось прежним.</p>
<div class="scroll"><table><thead><tr><th>Этап</th><th>Кадров</th><th>По границам</th><th>Потери</th><th>Лучшее удержание</th></tr></thead><tbody>${rows}</tbody></table></div>
<p class="hint">Слева от стрелки показан исходный режим с коротким прогнозом, справа — режим с дополнительным сопровождением. Сравнение на одних и тех же кадрах. После подготовки обработано ${summary.frames} кадров, из них ${summary.rawHits} с полным ID.</p>
<section><h2>Покадровое сравнение</h2><nav><button data-phase="edge">За край</button><button data-phase="hand">Рука</button><button data-phase="ready">Подготовка</button></nav>
<div id="key"></div><small>Исходный режим</small><svg id="a" viewBox="0 0 1000 28" preserveAspectRatio="none"></svg><small>Сопровождение по границам</small><svg id="b" viewBox="0 0 1000 28" preserveAspectRatio="none"></svg>
<input type="range" id="scrub" min="0" aria-label="Выбрать кадр"><div class="times"><span id="min"></span><span id="max"></span></div><output id="detail"></output><p class="hint">Нажмите на полосу или переместите ползунок. Время дано от начала захвата. Длинные промежутки без ID могут включать время отсутствия метки в кадре.</p></section>
<section><h2>Что произошло у границы</h2><ul>
<li><b>49,82 с</b> · Справа удалось получить одну дополнительную позу. Затем удержание прервалось.</li>
<li><b>53,41 с</b> · Снизу сопровождение продлилось шесть кадров до возврата ID. По оценке позы за границей оказалось до 34% площади.</li>
<li><b>55,80 с</b> · Слева два наблюдения и один прогноз сохранили удержание до возврата ID.</li>
<li><b>56,80 с</b> · Сверху за кадром оказалось около 49%, затем 56% площади. Трекер ещё выдавал позу, но не смог удержать её до возврата ID.</li></ul></section>
<section><h2>Условия и ограничения</h2><p>Поток ZET 1280 × 720 через AVFoundation, обработка 800 × 450 в Node.js и WASM. При запросе 30 Гц фактическая частота составила ${report.total.inputHz.toFixed(2).replace('.', ',')} Гц. Камера работала без захвата звука. Изображения не сохранялись.</p>
<p>Разметка этапов приблизительна и соответствует сигналам оператору. Доля квадрата вне кадра рассчитана по проекции частичной позы, независимого эталона нет. Продолжительность пропуска включает само перекрытие. Затухание и паузы между кадрами больше 150 мс прерывают удержание.</p>
<p>Вместе с подготовкой получено ${frames.length} кадров, 299 полных распознаваний и 23 частичных позы. После подготовки — 15 частичных поз из 30 попыток. Для этих 30 попыток медиана дополнительного расчёта 1,085 мс, p95 равен 4,205 мс. Сенсор и отрисовка не измерялись.</p></section>
<script>
const data=${json}, $=id=>document.getElementById(id);
const legend={tracking:['Полный ID','#087b6d'],partial:['По границам','#7453bd'],predicted:['Прогноз','#eaa428'],fading:['Затухание','#d96a44'],lost:['Потеря','#c0c9cd'],searching:['До захвата','#d8dfdf']};
$('key').innerHTML=Object.values(legend).map(([s,c])=>'<span><i style="background:'+c+'"></i>'+s+'</span>').join('');
const seconds=t=>(t/1000).toFixed(3).replace('.',',')+' с';
let list,lo,hi;
function x(t){return 1000*(t-lo)/(hi-lo)}
function update(){
 const row=list[+$('scrub').value];
 $('detail').textContent=seconds(row[0])+'   ·   '+legend[row[2]][0]+' → '+legend[row[3]][0]+(row[4]===null?'':'   ·   За краем ≈ '+row[4].toFixed(1).replace('.',',')+'%   ·   Найдено переходов '+row[5]);
 document.querySelectorAll('svg line').forEach(l=>{l.setAttribute('x1',x(row[0]));l.setAttribute('x2',x(row[0]))})
}
function select(which){
 list=data.filter(r=>r[1]===which);lo=list[0][0];hi=list.at(-1)[0]+100;
 for(const b of document.querySelectorAll('button'))b.setAttribute('aria-pressed',String(b.dataset.phase===which));
 $('min').textContent=seconds(lo);$('max').textContent=seconds(list.at(-1)[0]);$('scrub').max=list.length-1;
 $('scrub').value=which==='edge'?list.findIndex(r=>r[0]===53708):Math.max(0,list.findIndex(r=>r[3]==='partial'));
 ['a','b'].forEach((id,j)=>{
 const s=$(id);
 s.innerHTML=list.map((r,k)=>'<rect x="'+x(r[0])+'" width="'+(x(list[k+1]?.[0]??hi)-x(r[0])+.25)+'" height="28" fill="'+legend[r[2+j]][1]+'"/>').join('')+'<line y1="0" y2="28" stroke="#101c27" stroke-width="3"/>';
 s.onclick=e=>{const box=s.getBoundingClientRect(),t=lo+(hi-lo)*(e.clientX-box.left)/box.width;$('scrub').value=list.findLastIndex(r=>r[0]<=t);update()}
 });update()
}
$('scrub').oninput=update;document.querySelectorAll('button').forEach(b=>b.onclick=()=>select(b.dataset.phase));select('edge');
</script></html>`);
