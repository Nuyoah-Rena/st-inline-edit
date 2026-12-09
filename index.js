import { saveChatDebounced, updateMessageBlock, messageFormatting, eventSource, event_types, chat, streamingProcessor } from '../../../../script.js';
jQuery(() => {
    let savedSelection = '';
    const $parentDoc = $(window.parent.document);

    // 🌟 老板发明的神级外挂：时光机存储库！
    // 直接挂在「消息对象」身上（WeakMap），而不是记楼层号：删楼 / 插楼后历史跟着消息走，不会串楼；
    // 每个 swipe 分开存，左右滑换回复不串。仅存内存：刷新页面、切换聊天后清空。
    const timeMachine = new WeakMap();

    // 🌟 老板发明的神级外挂：打包与 Emoji Token 压缩机！
    function packageResult(rawText, fStart, fEnd) {
        // 🎯 防代码块门框被切碎
        let safeStart = fStart;
        let safeEnd = fEnd;
        const beforeSegment = rawText.substring(Math.max(0, safeStart - 40), safeStart);
        const afterSegment = rawText.substring(safeEnd, Math.min(rawText.length, safeEnd + 40));
        const topMatch = beforeSegment.match(/```\S*[ \t]*\r?\n[ \t]*$/);
        const bottomMatch = afterSegment.match(/^[ \t]*\r?\n[ \t]*```/);
        if (topMatch && bottomMatch) { safeStart -= topMatch[0].length; safeEnd += bottomMatch[0].length; }

        const notebook = getDecorationNotebook(rawText);
        const tokens = new Map();
        let tokenCounter = 1;
        let tokenizedText = "";
        let lastIdx = safeStart;

        // 🛡️ 修复拼接漏洞：只遍历选中范围内的、且没有重叠的实体！
        const jumpKeys = Array.from(notebook.jumpRight.keys()).sort((a, b) => a - b);
        for (const start of jumpKeys) {
            const end = notebook.jumpRight.get(start);
            // 确保实体完全在选区内，且起步坐标大于上一次拼接结束点（防 AST 重叠！）
            if (start >= lastIdx && end <= safeEnd) {
                const part = rawText.substring(start, end);

                // 压缩链接的 URL 部分 (把长于 20 个字的网址变成 Emoji)
                if (rawText[start] === ']' && rawText[start + 1] === '(') {
                    const urlPart = rawText.substring(start + 1, end);
                    if (urlPart.length > 20 || urlPart.includes('\n')) {
                        tokenizedText += rawText.substring(lastIdx, start + 1); // 补齐之前的普通文字，并保留到 ]
                        const tokenId = `[🔗隐形网址${tokenCounter++}]`;
                        tokens.set(tokenId, urlPart);
                        tokenizedText += tokenId;
                        lastIdx = end;
                        continue;
                    }
                }
                // 压缩整个 Markdown 图片
                else if (rawText[start] === '!' && rawText[start + 1] === '[') {
                    if (part.length > 20 || part.includes('\n')) {
                        tokenizedText += rawText.substring(lastIdx, start); // 补齐之前的普通文字
                        const tokenId = `[🖼️隐形图片${tokenCounter++}]`;
                        tokens.set(tokenId, part);
                        tokenizedText += tokenId;
                        lastIdx = end;
                        continue;
                    }
                }
            }
        }
        // 扫尾：把最后剩下的正常文字补进去
        if (lastIdx < safeEnd) {
            tokenizedText += rawText.substring(lastIdx, safeEnd);
        }

        return {
            text: tokenizedText,
            tokens,
            start: safeStart,
            end: safeEnd,
            rawChunk: rawText.substring(safeStart, safeEnd)
        };
    }

    // 🔧 消息对象获取器（直接读酒馆的 chat 数组，切换聊天后也会自动指向新聊天）
    function getMessageObj(mesid) {
        return chat[mesid] || null;
    }

    // ⏳ 这层是否正在被流式输出写入（直接问酒馆的流式处理器，正在写哪层就只拦哪层）
    function isMesGenerating(mesid) {
        return !!streamingProcessor && !streamingProcessor.isFinished && streamingProcessor.messageId === mesid;
    }

    // 🎨 用酒馆原生渲染器渲染一段 Markdown（与楼层显示一致：带正则、按 user/char 区分）
    function renderMessageHtml(mdText, mesid) {
        if (!mdText) return '';
        const msgObj = getMessageObj(mesid);
        try {
            return messageFormatting(mdText, msgObj?.name ?? '', !!msgObj?.is_system, !!msgObj?.is_user, mesid);
        } catch (e) {
            return escapeHtml(mdText).replace(/\n/g, '<br>');
        }
    }

    // 💾 时光机：读取 / 塞入该消息（当前 swipe）的历史栈（最新在前，最多 3 个）
    function getHistory(msgObj) {
        const perSwipe = msgObj && timeMachine.get(msgObj);
        return (perSwipe && perSwipe.get(msgObj.swipe_id ?? 0)) || [];
    }
    function pushHistory(msgObj, text) {
        if (!msgObj) return;
        let perSwipe = timeMachine.get(msgObj);
        if (!perSwipe) { perSwipe = new Map(); timeMachine.set(msgObj, perSwipe); }
        const swipeKey = msgObj.swipe_id ?? 0;
        const arr = perSwipe.get(swipeKey) || [];
        arr.unshift({ text, time: Date.now() });
        if (arr.length > 3) arr.length = 3;
        perSwipe.set(swipeKey, arr);
    }

    // 🔗 把编辑框里的 [🔗隐形网址N] / [🖼️隐形图片N] 还原成真身
    function detokenize(text, tokens) {
        let out = text;
        if (tokens) {
            for (const [tokenId, original] of tokens.entries()) {
                if (out.includes(tokenId)) out = out.split(tokenId).join(original);
            }
        }
        return out;
    }

    // 🔄 统一更新消息并保持 UI 状态（无脑双保险版）
    async function applyMessageUpdate(mesid, newText, scrollBefore) {
        const $msgBlock = $parentDoc.find(`.mes[mesid="${mesid}"]`);
        const openIndexes = [];
        $msgBlock.find('details').each(function(idx) { if (this.open) openIndexes.push(idx); });

        const targetMsg = getMessageObj(mesid);
        if (!targetMsg) { window.parent.alert('❌ 系统底层找不到该消息！'); return false; }

        targetMsg.mes = newText;
        if (Array.isArray(targetMsg.swipes) && typeof targetMsg.swipe_id === 'number') {
            targetMsg.swipes[targetMsg.swipe_id] = newText;
        }

        // 與酒館原生「編輯→完成」同一套流程：MESSAGE_EDITED → 重繪該樓 → MESSAGE_UPDATED → 保存
        // （不觸發 CHARACTER_MESSAGE_RENDERED，避免被當成新生成 / swipe）
        try { await eventSource.emit(event_types.MESSAGE_EDITED, mesid); } catch (e) { console.error('[划词编辑] MESSAGE_EDITED', e); }
        updateMessageBlock(mesid, targetMsg);
        try { await eventSource.emit(event_types.MESSAGE_UPDATED, mesid); } catch (e) { console.error('[划词编辑] MESSAGE_UPDATED', e); }
        saveChatDebounced();

        setTimeout(() => {
            const $newDetails = $parentDoc.find(`.mes[mesid="${mesid}"]`).find('details');
            openIndexes.forEach(idx => { if ($newDetails[idx]) $newDetails[idx].open = true; });
            $parentDoc.find('#chat').scrollTop(scrollBefore);
        }, 150);

        return true;
    }

    function escapeHtml(text) {
        return text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    // 🛡️ 反引号护盾统一处理（修复无限死循环版）
    function skipBackticks(raw, i, state) {
        const { inCodeUntil, inCodeCloseLen } = state;
        if (i > inCodeUntil) {
            let tickLen = 1;
            while (raw[i + tickLen] === '`') tickLen++;
            const nextTick = raw.indexOf('`'.repeat(tickLen), i + tickLen);
            if (nextTick !== -1 && (tickLen >= 3 || !raw.substring(i, nextTick).match(/\n[ \t\r]*\n/))) {
                state.inCodeUntil = nextTick;
                state.inCodeCloseLen = tickLen;
                return i + tickLen; // 成功跨越左门框，坐标前进！
            }
        } else if (i === inCodeUntil) {
            state.inCodeUntil = -1;
            return i + inCodeCloseLen; // 成功跨越右门框，坐标前进！
        }
        return i; // 假门框，原路返回（坐标没变）
    }

    // ==================== 🛠️ 核心解析工具：护盾与天平 ====================

    // 🛡️ 标签护盾：无视属性里的 >，精准找闭合，死守“空行不可跨越”的物理铁律！
    function getHtmlTagEnd(raw, i) {
        let j = i + 1;
        let inQuote = null;
        let waitQuote = false;
        const max = raw.length; // 无限体力包容巨图
        while (j < max) {
            const c = raw[j];

            if (inQuote) {
                if (c === inQuote) inQuote = null; // 退出引号
            } else {
            // 🚨 老板发明的神级物理结界：只有在引号外面，才严禁跨越空行！
                if (c === '\n') {
                    let k = j + 1;
                    while(k < max && (raw[k] === ' ' || raw[k] === '\r' || raw[k] === '\t')) k++;
                    if (k < max && raw[k] === '\n') return -1;
                }

                if (c === '=') waitQuote = true;
                else if (c === '"' || c === "'") {
                    if (waitQuote) inQuote = c;
                    waitQuote = false;
                } else if (c === '>') return j; // 完美闭合
                else if (c !== ' ' && c !== '\n' && c !== '\r' && c !== '\t') waitQuote = false;
            }
            j++;
        }
        return -1; // 扫到底都没找到，安全放弃，绝不用盲目的 indexOf 去瞎兜底！
    }

    // ⚖️ 套娃天平：跨越所有嵌套，智能换行死锁 + 精准定向防弹衣！
    function findBalanced(raw, start, openChar, closeChar, isUrl = false) {
        let balance = 1;
        let j = start;
        let inQuote = null;
        const max = raw.length;

        while (j < max) {
        // 🚨 铁血防线：如果是解析网址的 ()，严禁任何换行！
            if (raw[j] === '\n') {
                if (isUrl) return -1; // 网址遇到换行当场死刑
                // 普通方括号允许换行，但严禁空行（双换行）
                let k = j + 1;
                while(k < max && (raw[k] === ' ' || raw[k] === '\r' || raw[k] === '\t')) k++;
                if (k < max && raw[k] === '\n') return -1;
            }

            if (raw[j] === '\\') { j += 2; continue; } // 无视转义

            // 👑 老板的终极打脸修改：只有在解析 URL () 时，才准穿防弹衣！
            // 在 [] 里穿防弹衣会导致[I'm a boy] 的 ] 被生生吞掉！
            if (isUrl && (raw[j] === '"' || raw[j] === "'")) {
                if (!inQuote) inQuote = raw[j];
                else if (raw[j] === inQuote) inQuote = null;
                j++; continue;
            }

            if (inQuote) { j++; continue; }

            if (raw[j] === openChar) balance++;
            else if (raw[j] === closeChar) {
                balance--;
                if (balance === 0) return j;
            }
            j++;
        }
        return -1;
    }

    // ==================== 视觉映射工具 ====================

    // 引擎一：可见文本映射（影子方案）
    function buildVisibleMap(rawText) {
        if (!rawText) return { str: '', map:[] };
        let str = '';
        const map = [];
        let i = 0;
        const skipTails = new Set();
        const tickState = { inCodeUntil: -1, inCodeCloseLen: 0 };

        while (i < rawText.length) {

            // 0. 智能行内代码护盾（安全防卡死版）
            if (rawText[i] === '`') {
                const nextI = skipBackticks(rawText, i, tickState);
                if (nextI !== i) {
                    i = nextI;
                    continue;
                }
            }

            const inCode = i < tickState.inCodeUntil;

            // 1. HTML 注释
            if (!inCode && rawText.startsWith('<!--', i)) {
                const end = rawText.indexOf('-->', i + 4);
                i = end === -1 ? rawText.length : end + 3;
                continue;
            }

            // 2. HTML 标签
            if (!inCode && rawText[i] === '<' && (/[a-zA-Z]/.test(rawText[i + 1] || '') || (rawText[i + 1] === '/' && /[a-zA-Z]/.test(rawText[i + 2] || '')))) {
                const end = getHtmlTagEnd(rawText, i);
                if (end !== -1) { i = end + 1; continue; }
            }

            // 2b. Markdown 图片
            if (!inCode && rawText[i] === '!' && rawText[i + 1] === '[') {
                const closeBracket = findBalanced(rawText, i + 2, '[', ']');
                if (closeBracket !== -1 && rawText[closeBracket + 1] === '(') {
                    const closeParen = findBalanced(rawText, closeBracket + 2, '(', ')', true);
                    if (closeParen !== -1) { i = closeParen + 1; continue; }
                }
            }

            // 3. Markdown 链接
            if (!inCode && rawText[i] === '[') {
                const closeBracket = findBalanced(rawText, i + 1, '[', ']');
                if (closeBracket !== -1 && rawText[closeBracket + 1] === '(') {
                    const closeParen = findBalanced(rawText, closeBracket + 2, '(', ')', true);
                    if (closeParen !== -1) {
                        skipTails.add(closeBracket);
                        i++; continue;
                    }
                }
            }

            // 3b. ](url) 尾段跳过
            if (!inCode && rawText[i] === ']' && rawText[i + 1] === '(' && skipTails.has(i)) {
                const closeParen = findBalanced(rawText, i + 2, '(', ')', true);
                if (closeParen !== -1) { i = closeParen + 1; continue; }
            }

            // 4. Markdown 格式符（加粗、斜体等，注意：这里加上了单反引号的兜底跳过，防畸形文本！）
            if (!inCode && (rawText[i] === '*' || rawText[i] === '_' || rawText[i] === '~' || rawText[i] === '`')) {
                if (rawText[i + 1] === rawText[i] && rawText[i] !== '`') {
                    i += 2;
                    continue;
                }
                i++;
                continue;
            }

            // 5. HTML 实体解码
            if (!inCode && rawText[i] === '&') {
                const semi = rawText.indexOf(';', i + 1);
                if (semi !== -1 && semi - i <= 35 && /^&[a-zA-Z0-9#]+;$/.test(rawText.substring(i, semi + 1))) {
                    const decoded = decodeEntity(rawText.substring(i, semi + 1));
                    if (decoded) {
                        for (const ch of decoded) {
                            str += ch;
                            map.push([i, semi + 1]);
                            if (ch.length === 2) map.push([i, semi + 1]);
                        }
                        i = semi + 1;
                        continue;
                    }
                }
            }

            // 6. 其他字符
            const char = String.fromCodePoint(rawText.codePointAt(i));
            str += char;
            map.push([i, i + char.length]);
            if (char.length === 2) map.push([i, i + char.length]);
            i += char.length;
        }

        return { str, map };
    }
// 🔍 詞彙替換專用全文掃描：複用反引號/標籤/圖片/網址/實體護盾，額外跳過 <style>/<script>
    function buildReplaceScanMap(rawText) {
        if (!rawText) return { str: '', map: [] };
        let str = '';
        const map = [];
        const lowerRaw = rawText.toLowerCase();
        let i = 0;
        const skipTails = new Set();
        const tickState = { inCodeUntil: -1, inCodeCloseLen: 0 };

        while (i < rawText.length) {
            if (rawText[i] === '`') {
                const nextI = skipBackticks(rawText, i, tickState);
                if (nextI !== i) { i = nextI; continue; }
            }

            const inCode = i < tickState.inCodeUntil;

            // 1. HTML 註釋
            if (!inCode && rawText.startsWith('<!--', i)) {
                const end = rawText.indexOf('-->', i + 4);
                i = end === -1 ? rawText.length : end + 3;
                continue;
            }

            // 1b. <style> / <script> 整塊跳過（防狀態欄 CSS/JS 誤傷）
            if (!inCode && rawText[i] === '<') {
                if (lowerRaw.startsWith('<style', i) && /[\s>]/.test(rawText[i + 6] || '')) {
                    const closeIdx = lowerRaw.indexOf('</style>', i + 6);
                    i = closeIdx === -1 ? rawText.length : closeIdx + 8;
                    continue;
                }
                if (lowerRaw.startsWith('<script', i) && /[\s>]/.test(rawText[i + 7] || '')) {
                    const closeIdx = lowerRaw.indexOf('</script>', i + 7);
                    i = closeIdx === -1 ? rawText.length : closeIdx + 9;
                    continue;
                }
            }

            // 2. HTML 標籤（<br> 保留換行避免兩行黏在一起）
            if (!inCode && rawText[i] === '<' && (/[a-zA-Z]/.test(rawText[i + 1] || '') || (rawText[i + 1] === '/' && /[a-zA-Z]/.test(rawText[i + 2] || '')))) {
                const end = getHtmlTagEnd(rawText, i);
                if (end !== -1) {
                    if (/^<br\s*\/?>$/i.test(rawText.slice(i, end + 1))) {
                        str += '\n';
                        map.push({ start: i, end: end + 1, inCode: false, synthetic: true });
                    }
                    i = end + 1;
                    continue;
                }
            }

            // 2b. Markdown 圖片
            if (!inCode && rawText[i] === '!' && rawText[i + 1] === '[') {
                const closeBracket = findBalanced(rawText, i + 2, '[', ']');
                if (closeBracket !== -1 && rawText[closeBracket + 1] === '(') {
                    const closeParen = findBalanced(rawText, closeBracket + 2, '(', ')', true);
                    if (closeParen !== -1) { i = closeParen + 1; continue; }
                }
            }

            // 3. Markdown 鏈接（只保留可見文字）
            if (!inCode && rawText[i] === '[') {
                const closeBracket = findBalanced(rawText, i + 1, '[', ']');
                if (closeBracket !== -1 && rawText[closeBracket + 1] === '(') {
                    const closeParen = findBalanced(rawText, closeBracket + 2, '(', ')', true);
                    if (closeParen !== -1) { skipTails.add(closeBracket); i++; continue; }
                }
            }

            // 3b. ](url) 尾段跳過
            if (!inCode && rawText[i] === ']' && rawText[i + 1] === '(' && skipTails.has(i)) {
                const closeParen = findBalanced(rawText, i + 2, '(', ')', true);
                if (closeParen !== -1) { i = closeParen + 1; continue; }
            }

            // 4. Markdown 格式符
            if (!inCode && (rawText[i] === '*' || rawText[i] === '_' || rawText[i] === '~' || rawText[i] === '`')) {
                if (rawText[i + 1] === rawText[i] && rawText[i] !== '`') { i += 2; continue; }
                i++; continue;
            }

            // 5. HTML 實體
            if (!inCode && rawText[i] === '&') {
                const semi = rawText.indexOf(';', i + 1);
                if (semi !== -1 && semi - i <= 35 && /^&[a-zA-Z0-9#]+;$/.test(rawText.substring(i, semi + 1))) {
                    const decoded = decodeEntity(rawText.substring(i, semi + 1));
                    if (decoded) {
                        for (const ch of decoded) {
                            str += ch;
                            const cell = { start: i, end: semi + 1, inCode, synthetic: false };
                            map.push(cell);
                            if (ch.length === 2) map.push(cell);
                        }
                        i = semi + 1;
                        continue;
                    }
                }
            }

            // 6. 一般字符
            const char = String.fromCodePoint(rawText.codePointAt(i));
            str += char;
            const cell = { start: i, end: i + char.length, inCode, synthetic: false };
            map.push(cell);
            if (char.length === 2) map.push(cell);
            i += char.length;
        }

        return { str, map };
    }

    // 精確匹配（簡繁嚴格不通用，可選是否區分大小寫，並阻斷橫跨 HTML 標籤 / Markdown 符號的殘缺匹配）
 function findReplaceMatches(rawText, query, caseSensitive = false) {
     const scan = buildReplaceScanMap(rawText);
     const matches = [];
     if (!query) return { scan, matches };

     const re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'g' : 'gi');
     let m;
     while ((m = re.exec(scan.str)) !== null) {
         const idx = m.index;
         const mLen = m[0].length;
         if (mLen === 0) break;

         let safe = true;
         let isCode = false;
         for (let k = idx; k < idx + mLen; k++) {
             const cur = scan.map[k];
             if (!cur || cur.synthetic) { safe = false; break; }
             if (cur.inCode) isCode = true;
             if (k > idx) {
                 const prev = scan.map[k - 1];
                 // 檢查字與字之間是否夾了被跳過的標籤/格式符（例如 **這**裡）
                 if (prev.start !== cur.start && prev.end !== cur.start) {
                     safe = false; break;
                 }
             }
         }

         if (safe) {
             matches.push({
                 visStart: idx,
                 visEnd: idx + mLen,
                 rawStart: scan.map[idx].start,
                 rawEnd: scan.map[idx + mLen - 1].end,
                 isCode
             });
         } else {
             re.lastIndex = idx + 1;
         }
     }
     return { scan, matches };
 }
    
    // HTML 实体解码（包含浏览器黑科技全量覆盖 + 毫秒级性能缓存芯片）
    let _entityDecoder = null;
    const _entityCache = Object.create(null);

    function decodeEntity(entity) {
        // 1. 记忆芯片：只要查过，0延迟极速放行
        if (entity in _entityCache) return _entityCache[entity];

        // 2. 核心高频字典
        const map = {
            '&amp;': '&', '&lt;': '<', '&gt;': '>',
            '&quot;': '"', '&apos;': "'", '&nbsp;': ' '
        };
        const lower = entity.toLowerCase();
        if (map[lower] !== undefined) {
            _entityCache[entity] = map[lower];
            return map[lower];
        }

        let m = entity.match(/^&#(\d+);$/);
        if (m) { try { const r = String.fromCodePoint(+m[1]); _entityCache[entity] = r; return r; } catch(e) {} }
        m = entity.match(/^&#x([0-9a-f]+);$/i);
        if (m) { try { const r = String.fromCodePoint(parseInt(m[1], 16)); _entityCache[entity] = r; return r; } catch(e) {} }

        // 🌟 终极外挂：白嫖浏览器全量实体字典
        if (typeof document !== 'undefined') {
            if (!_entityDecoder) _entityDecoder = document.createElement('textarea');
            _entityDecoder.innerHTML = entity;
            const decoded = _entityDecoder.value;
            // 认识就返回真身；连浏览器都不认识就返回 null
            if (decoded !== entity) {
                _entityCache[entity] = decoded;
                return decoded;
            }
        }

        // 哪怕是假货也记下来，防止下次遇到又去动用 DOM 耗能
        _entityCache[entity] = null;
        return null;
    }

    // ==================== 引擎二：DNA + 邻居/排位 ====================

    // DOM 侧：暴力提取字母数字汉字
    function getDOMDNA(domText) {
        if (!domText) return '';
        return domText.match(/[\p{L}\p{N}]/gu)?.join('') || '';
    }

    // Raw 侧 DNA + map：剥光后每个字母数字汉字记录在 raw 的范围
    function getRawDNA(rawText) {
        if (!rawText) return { str: '', map:[] };
        let str = '';
        const map = [];
        const isAlphaNum = /^[\p{L}\p{N}]$/u;
        let i = 0;
        const skipTails = new Set();
        const tickState = { inCodeUntil: -1, inCodeCloseLen: 0 };

        while (i < rawText.length) {

            // 0. 智能行内代码护盾（安全防卡死版）
            if (rawText[i] === '`') {
                const nextI = skipBackticks(rawText, i, tickState);
                if (nextI !== i) {
                    i = nextI;
                    continue;
                }
            }

            const inCode = i < tickState.inCodeUntil;

            // 1. HTML 注释
            if (!inCode && rawText.startsWith('<!--', i)) {
                const end = rawText.indexOf('-->', i + 4);
                i = end === -1 ? rawText.length : end + 3;
                continue;
            }

            // 2. HTML 标签
            if (!inCode && rawText[i] === '<' && (/[a-zA-Z]/.test(rawText[i + 1] || '') || (rawText[i + 1] === '/' && /[a-zA-Z]/.test(rawText[i + 2] || '')))) {
                const end = getHtmlTagEnd(rawText, i);
                if (end !== -1) { i = end + 1; continue; }
            }

            // 2b. Markdown 图片
            if (!inCode && rawText[i] === '!' && rawText[i + 1] === '[') {
                const closeBracket = findBalanced(rawText, i + 2, '[', ']');
                if (closeBracket !== -1 && rawText[closeBracket + 1] === '(') {
                    const closeParen = findBalanced(rawText, closeBracket + 2, '(', ')', true);
                    if (closeParen !== -1) { i = closeParen + 1; continue; }
                }
            }

            // 3. Markdown 链接
            if (!inCode && rawText[i] === '[') {
                const closeBracket = findBalanced(rawText, i + 1, '[', ']');
                if (closeBracket !== -1 && rawText[closeBracket + 1] === '(') {
                    const closeParen = findBalanced(rawText, closeBracket + 2, '(', ')', true);
                    if (closeParen !== -1) {
                        skipTails.add(closeBracket);
                        i++; continue;
                    }
                }
            }

            // 3b. Markdown 链接尾部
            if (!inCode && rawText[i] === ']' && rawText[i + 1] === '(' && skipTails.has(i)) {
                const closeParen = findBalanced(rawText, i + 2, '(', ')', true);
                if (closeParen !== -1) { i = closeParen + 1; continue; }
            }

            // 5. HTML 实体
            if (!inCode && rawText[i] === '&') {
                const semi = rawText.indexOf(';', i + 1);
                if (semi !== -1 && semi - i <= 35 && /^&[a-zA-Z0-9#]+;$/.test(rawText.substring(i, semi + 1))) {
                    const decoded = decodeEntity(rawText.substring(i, semi + 1));
                    if (decoded) {
                        for (const ch of decoded) {
                            if (isAlphaNum.test(ch)) {
                                str += ch;
                                map.push([i, semi + 1]);
                                if (ch.length === 2) map.push([i, semi + 1]);
                            }
                        }
                        i = semi + 1;
                        continue;
                    }
                }
            }

            // 6. 其他字符
            const char = String.fromCodePoint(rawText.codePointAt(i));
            if (isAlphaNum.test(char)) {
                str += char;
                map.push([i, i + char.length]);
                if (char.length === 2) map.push([i, i + char.length]);
            }
            i += char.length;
        }

        return { str, map };
    }

    // 获取 DOM 选中的上下/左右邻居 DNA + DOM 排位
    function getSelectionContextDNA() {
        const ctx = { up: '', down: '', left: '', right: '', domRank: -1 };
        try {
            const sel = window.parent.getSelection();
            if (!sel || sel.rangeCount === 0) return ctx;
            const range = sel.getRangeAt(0);

            const $block = $(range.startContainer).closest('p, li, summary, div, blockquote');
            if (!$block.length) return ctx;

            // 上下邻居：整段 DNA
            ctx.up = getDOMDNA($block.prev().text() || '');
            ctx.down = getDOMDNA($block.next().text() || '');

            // 左右邻居：完整句 DNA
            const selectedText = sel.toString();


            // 🚨 终极暴力美学：直接用原生 Range 获取纯正物理切片，彻底废弃 Selection 的自动换行符污染长度！
            const blockPreRange = range.cloneRange();
            blockPreRange.selectNodeContents($block[0]);
            blockPreRange.setEnd(range.startContainer, range.startOffset);

            const $endBlock = $(range.endContainer).closest('p, li, summary, div, blockquote');
            const blockPostRange = range.cloneRange();
            blockPostRange.selectNodeContents($endBlock.length ? $endBlock[0] : $block[0]);
            blockPostRange.setStart(range.endContainer, range.endOffset);

            const leftDOMText = blockPreRange.toString();
            const rightDOMText = blockPostRange.toString();

            ctx.left = getDOMDNA(leftDOMText).slice(-40);
            ctx.right = getDOMDNA(rightDOMText).slice(0, 40);

            // ⚡ 终极 DOM 排位法：直接用虚拟光标截断，无视任何俄罗斯套娃标签！
            const selectedDNA = getDOMDNA(selectedText);
            const $mesText = $block.closest('.mes_text');

            // 🚨 救命锁 1：如果选区是空的（选中了空气），直接拒绝加班，防死机！
            if (!$mesText.length || !selectedDNA) {
                ctx.domRank = -1;
            } else {
                const preRange = range.cloneRange();
                preRange.setStart($mesText[0], 0);
                preRange.setEnd(range.startContainer, range.startOffset);

                const preDNA = getDOMDNA(preRange.toString());

                // 🚨 改用全量定位防止跨界重叠被截断，统一强制步长为 1！
                const fullDOMDNA = getDOMDNA($mesText.text() || '');
                const exactOffset = preDNA.length;
                let rank = 0;
                let searchPos = 0;
                while (true) {
                    const idx = fullDOMDNA.indexOf(selectedDNA, searchPos);
                    // 仅统计在此绝对位移量之前的真实匹配项
                    if (idx === -1 || idx >= exactOffset) break;
                    rank++;
                    searchPos = idx + 1; // 恢复与 findByDNA 强制对齐的步长 1
                }
                ctx.domRank = rank;
            }

        } catch(e) {}
        return ctx;
    }

    // 多候选区分：邻居整段命中优先 → DOM 排位兜底
    function pickCandidate(matches, fullDNA, selLen, ctx) {
        // 第零层：同一句话的左右邻居（严格贴边，两边都要对上）优先——恰好只有一个候选通过，就是它
        // 防止被正则隐藏的 tag / 状态栏里的同名词，靠宽松的上下邻居混进候选，再被排位错开一位选中
        // 没有通过或通过多个时，当这层不存在，完全按下面原有逻辑走
        if (ctx.left || ctx.right) {
            const strict = matches.filter(dnaStart => {
                const okL = !ctx.left || fullDNA.substring(0, dnaStart).endsWith(ctx.left);
                const okR = !ctx.right || fullDNA.substring(dnaStart + selLen).startsWith(ctx.right);
                return okL && okR;
            });
            if (strict.length === 1) return strict[0];
        }

        // 第一层：邻居法
        const winners = [];
        for (const dnaStart of matches) {
            const beforeDNA = fullDNA.substring(0, dnaStart);
            const afterDNA = fullDNA.substring(dnaStart + selLen);

            let hit = false;

            // 🚨 修复Bug1：上下段落邻居采用安全视距防止穿透，左右相邻句采用严格边缘匹配
            if (ctx.up && ctx.up.length > 0 && beforeDNA.slice(-(ctx.up.length + 500)).includes(ctx.up)) hit = true;
            if (!hit && ctx.down && ctx.down.length > 0 && afterDNA.slice(0, ctx.down.length + 500).includes(ctx.down)) hit = true;
            if (!hit && ctx.left && ctx.left.length > 0 && beforeDNA.endsWith(ctx.left)) hit = true;
            if (!hit && ctx.right && ctx.right.length > 0 && afterDNA.startsWith(ctx.right)) hit = true;

            if (hit) winners.push(dnaStart);
        }

        if (winners.length === 1) return winners[0];

        // 第二层：DOM 排位法精准兜底
        if (ctx.domRank >= 0 && ctx.domRank < matches.length) {
            const fallbackCandidate = matches[ctx.domRank];
            // 🚨 逻辑闭环锁：如果邻居法有留存人选，那排位选出的人【必须】在留存名单里！
            // 如果邻居法全军覆没 (winners.length === 0)，说明正则修改太狠，破釜沉舟直接信排位。
            if (winners.length === 0 || winners.includes(fallbackCandidate)) {
                return fallbackCandidate;
            }
        }

        return null;
    }

    // 引擎二主入口
    function findByDNA(rawText, selectedText) {
        const selectedDNA = getDOMDNA(selectedText);
        if (!selectedDNA) {
            return '⚠️ 选中内容无有效文字（全是标点/符号），无法定位。';
        }

        const { str: fullDNA, map: dnaMap } = getRawDNA(rawText);

        const matches = [];
        let searchFrom = 0;
        while (true) {
            const idx = fullDNA.indexOf(selectedDNA, searchFrom);
            if (idx === -1) break;
            matches.push(idx);
            searchFrom = idx + 1;
        }

        if (matches.length === 0) {
            // 引擎二失败，降级引擎三
            return findBySimilarity(rawText, selectedText);
        }

        let dnaStart;
        if (matches.length === 1) {
            dnaStart = matches[0];
        } else {
            const ctx = getSelectionContextDNA();
            const winner = pickCandidate(matches, fullDNA, selectedDNA.length, ctx);
            if (winner === null) {
                return `⚠️ 查出有 ${matches.length} 处相似内容，邻居和排位都无法区分，请提取多点文字。`;
            }
            dnaStart = winner;
        }

        const rawStart = dnaMap[dnaStart][0];
        const rawEnd = dnaMap[dnaStart + selectedDNA.length - 1][1];

        const { left, right } = expandForSelection(rawText, rawStart, rawEnd, selectedText);

        const fStart = rawStart - left;
        const fEnd = rawEnd + right;

        return packageResult(rawText, fStart, fEnd);

    }

    // ==================== 引擎三：80% 相似度兜底 ====================

    // 最长公共子序列长度（动态规划）
    function lcsLength(a, b) {
        if (!a || !b) return 0;
        const m = a.length, n = b.length;
        // 用一维数组节省内存
        let prev = new Array(n + 1).fill(0);
        let curr = new Array(n + 1).fill(0);
        for (let i = 1; i <= m; i++) {
            for (let j = 1; j <= n; j++) {
                if (a[i - 1] === b[j - 1]) {
                    curr[j] = prev[j - 1] + 1;
                } else {
                    curr[j] = Math.max(prev[j], curr[j - 1]);
                }
            }
            [prev, curr] = [curr, prev];
            curr.fill(0);
        }
        return prev[n];
    }

    // 相似度 = LCS / 选中目标长度（单向包含度）
    function similarity(a, b) {
        if (!a || !b) return 0;
        const lcs = lcsLength(a, b);
        return lcs / a.length;
    }

    // 👑 按空行把 raw 切成段（复辟上古防切锁：加装防单行死锁的终极版！）
    function splitByBlankLine(rawText) {
        const segments = [];
        const lines = rawText.split('\n');
        let currentStart = 0;
        let currentLines = [];
        let pos = 0;
        let inCodeBlock = false; // 👈 灵魂保险一：禁止强切代码块
        let inComment = false;   // 👈 灵魂保险二：禁止强切多行注释

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const trimmedLine = line.trim();

            if (trimmedLine.startsWith('```')) {
                inCodeBlock = !inCodeBlock;
                // 🛡️ 防死锁保险：如果这一行不仅以 ``` 开头，而且在同一行后面又出现了 ```（单行代码块秒开秒闭），立刻把锁关回去！
                if (trimmedLine.length >= 6 && trimmedLine.indexOf('```', 3) !== -1) {
                    inCodeBlock = !inCodeBlock;
                }
            }

            // 🚨 动态侦测 HTML 注释的开闭状态（绝对防吞版！）
            if (trimmedLine.includes('<!--')) inComment = true;
            if (trimmedLine.includes('-->')) inComment = false;

            const isBlank = trimmedLine === '';

            // 🚨 核心防线：只有在代码块外面 且 注释外面的空行，才允许切分拆散！
            if (isBlank && !inCodeBlock && !inComment) {
                if (currentLines.length > 0) {
                    const text = currentLines.join('\n');
                    segments.push({
                        text,
                        start: currentStart,
                        end: currentStart + text.length
                    });
                    currentLines = [];
                }
                pos += line.length + 1;
                currentStart = pos;
            } else {
                currentLines.push(line);
                pos += line.length + 1;
            }
        }

        // 🧹 循环结束后的终极扫尾：把最后剩下的内容打包推入
        if (currentLines.length > 0) {
            const text = currentLines.join('\n');
            segments.push({
                text,
                start: currentStart,
                end: currentStart + text.length
            });
        }
        return segments;
    }

    // 引擎三主入口
    function findBySimilarity(rawText, selectedText) {
        const selectedDNA = getDOMDNA(selectedText);
        if (!selectedDNA) {
            return '⚠️ 选中内容无有效文字，无法定位。';
        }

        const segments = splitByBlankLine(rawText);

        // 对每段算 DNA 和相似度
        const candidates = [];
        for (const seg of segments) {
            const segDNA = getDOMDNA(seg.text);
            if (!segDNA) continue;
            const sim = similarity(selectedDNA, segDNA);
            if (sim >= 0.8) {
                candidates.push({ seg, sim });
            }
        }

        if (candidates.length === 0) {
            return '⚠️ 找不到匹配的文本（引擎三也未命中）。请确认选中的内容确实存在于消息中。';
        }

        let winner;
        if (candidates.length === 1) {
            winner = candidates[0];
        } else {
            // 多候选 → 邻居佐证
            const ctx = getSelectionContextDNA();
            const validated = [];
            for (const cand of candidates) {
                const idx = segments.indexOf(cand.seg);
                const upSeg = idx > 0 ? getDOMDNA(segments[idx - 1].text) : '';
                const downSeg = idx < segments.length - 1 ? getDOMDNA(segments[idx + 1].text) : '';

                let hit = false;
                // 上下邻居整段相似度也要 80%+
                if (ctx.up && upSeg && similarity(ctx.up, upSeg) >= 0.8) hit = true;
                if (!hit && ctx.down && downSeg && similarity(ctx.down, downSeg) >= 0.8) hit = true;
                // 左右邻居：候选段内是否包含
                if (!hit && ctx.left && getDOMDNA(cand.seg.text).includes(ctx.left)) hit = true;
                if (!hit && ctx.right && getDOMDNA(cand.seg.text).includes(ctx.right)) hit = true;

                if (hit) validated.push(cand);
            }

            if (validated.length === 1) {
                winner = validated[0];
            } else {
                return `⚠️ 查出有 ${candidates.length} 处高度相似段落且无法精准区分，请多选中几个字进行定位。`;
            }
        }

        // 🚨 终结流氓逻辑：废除“命中后整段开全文”，贯彻“选多少给多少”！
        const { str: sDNA, map: sMap } = getRawDNA(winner.seg.text);
        if (!sDNA || sMap.length === 0) {
            return '⚠️ 无法精确定位边界。为遵循「选多少给多少」原则，已拦截强制展开全文的操作。';
        }

        // 提取用户划选内容的头尾特征（前后各取最多12个字作探针锚点）
        const actualLen = selectedDNA.length;
        // 🛡️ 防崩溃：加入 Math.min(actualLen) 防止用户只选 1 个字时截取越界
        const probeLen = Math.min(actualLen, Math.min(12, Math.max(2, Math.floor(actualLen / 3))));
        const headDNA = selectedDNA.substring(0, probeLen);
        const tailDNA = selectedDNA.substring(actualLen - probeLen);

        // 🔭 升级版：微距狙击雷达！废除贪婪暴搜，寻找“距离跨度”跟用户实际划选字数最接近的锚点！
        let bestHead = -1;
        let bestTail = -1;
        let minDiff = Infinity;

        let searchHead = 0;
        while (true) {
            const hIdx = sDNA.indexOf(headDNA, searchHead);
            if (hIdx === -1) break;

            let searchTail = hIdx;
            while (true) {
                const tIdx = sDNA.indexOf(tailDNA, searchTail);
                if (tIdx === -1) break;

                // 计算当前这对头尾在底板中的实际字数跨度
                const currentSpan = (tIdx + probeLen) - hIdx;
                const lengthDiff = Math.abs(currentSpan - actualLen);

                // 只要跨度最接近用户的实际划选字数，就立刻锁定！
                if (lengthDiff < minDiff) {
                    minDiff = lengthDiff;
                    bestHead = hIdx;
                    bestTail = tIdx;
                }

                // 🛡️ 铁血防线：如果向后找的跨度已经比用户选的字长了超过 50 个字，立即刹车，防止被相同的废词无限拉扯！
                if (currentSpan > actualLen + 50) break;

                searchTail = tIdx + 1;
            }
            searchHead = hIdx + 1;
        }

        // 🎯 动态容错：允许因底层排版符号导致的微小字数误差（最多允许 20 个字或总长的 25%）
        const maxAllowedDiff = Math.max(20, actualLen * 0.25);

        // 只有头尾锚点完美配对，且距离合格，才去精确截取边界
        if (bestHead !== -1 && bestTail !== -1 && minDiff <= maxAllowedDiff) {
            const relativeStart = sMap[bestHead][0];
            const relativeEnd = sMap[bestTail + probeLen - 1][1];

            const absStart = winner.seg.start + relativeStart;
            const absEnd = winner.seg.start + relativeEnd;

            // 挂载吸铁石吸附（确保边界的排版符号能带上，绝不多吸无关正文）
            const { left, right } = expandForSelection(rawText, absStart, absEnd, selectedText);

            const fStart = absStart - left;
            const fEnd = absEnd + right;

            return packageResult(rawText, fStart, fEnd);
        }

        // 如果找不到长度贴合的微观边界，拒绝强给全文，直接拦截报错
        return '⚠️ 模糊匹配成功，但选区微观边界锁定失败（可能由于排版干扰或重复词过多）。\n👉 为坚决捍卫「选多少给多少」体验，已拦截强制展开全文。请稍微调整选中范围后重试。';
    }

    function findInRaw(rawText, selectedText) {
        if (!selectedText || !selectedText.trim()) {
            return '⚠️ 选中内容为空';
        }

        // ===== 引擎一：精确可见映射 =====
        const { str: visibleStr, map: visibleMap } = buildVisibleMap(rawText);

        // 在可见字符串里找用户选中的原文（含标点空格）
        let matchCount = 0;
        let firstIdx = -1;
        let searchFrom = 0;
        while (true) {
            const idx = visibleStr.indexOf(selectedText, searchFrom);
            if (idx === -1) break;
            matchCount++;
            if (matchCount === 1) firstIdx = idx;
            searchFrom = idx + 1;
        }

        if (matchCount === 0 || matchCount > 1) {

            // ==========================================
            // 🚀 引擎 1.5：裸奔代码捕获网
            // ==========================================
            // 专治渲染器死机：遇到颜文字链接等没被渲染出的原样乱码，直接霸王硬上弓！
            if (matchCount === 0) {
                const nakedMatches = [];
                let sFrom = 0;
                while (true) {
                    const idx = rawText.indexOf(selectedText, sFrom);
                    if (idx === -1) break;

                    // 🗑️ 老板发明的神级物理垃圾桶过滤：防误抓废稿注释
                    // （注：补回了被吞掉的 <!-- 和 -->）
                    const lastOpen = rawText.lastIndexOf('<!--', idx);
                    const lastClose = rawText.lastIndexOf('-->', idx);
                    if (lastOpen !== -1 && lastOpen > lastClose) {
                        sFrom = idx + 1;
                        continue;
                    }

                    nakedMatches.push(idx);
                    sFrom = idx + selectedText.length;
                }

                if (nakedMatches.length > 0) {
                    let bestIdx = nakedMatches[0];

                    // 🛡️ 邻居包抄法：立体雷达 + 纯净脱水验证
                    if (nakedMatches.length > 1) {
                        const ctx = getSelectionContextDNA();
                        let maxScore = -1;

                        for (const idx of nakedMatches) {
                            let score = 0;
                            // 扩大视距到 150，容纳极端变态长网址
                            const before = rawText.substring(Math.max(0, idx - 150), idx);
                            const after = rawText.substring(idx + selectedText.length, Math.min(rawText.length, idx + selectedText.length + 150));

                            // 🌟 金子1：改用 getRawDNA 脱水，彻底扒掉底层 HTML 标签的伪装，防止属性名污染泥土指纹！
                            const dnaBefore = getRawDNA(before).str;
                            const dnaAfter = getRawDNA(after).str;

                            // 🌟 金子2：左右邻居为主力（10分），互相包含即命中，完美容忍底层长网址导致的长度不一
                            if (ctx.left && dnaBefore && (dnaBefore.includes(ctx.left) || ctx.left.includes(dnaBefore))) score += 10;
                            if (ctx.right && dnaAfter && (dnaAfter.includes(ctx.right) || ctx.right.includes(dnaAfter))) score += 10;

                            // 🌟 金子3：上下邻居为辅助（2分），立体防多胞胎撞车
                            if (ctx.up && dnaBefore && (dnaBefore.includes(ctx.up) || ctx.up.includes(dnaBefore))) score += 2;
                            if (ctx.down && dnaAfter && (dnaAfter.includes(ctx.down) || ctx.down.includes(dnaAfter))) score += 2;

                            if (score > maxScore) { maxScore = score; bestIdx = idx; }
                        }
                    }

                    const rawStart = bestIdx;
                    const rawEnd = bestIdx + selectedText.length;

                    // 挂上【白名单严格吸铁石】打扫边缘战场
                    const left = expandStrictLeft(rawText, rawStart);
                    const right = expandStrictRight(rawText, rawEnd);

                    const fStart = rawStart - left;
                    const fEnd = rawEnd + right;

                    return packageResult(rawText, fStart, fEnd);
                }
            }

            // 🧬 降级到引擎二：DNA 脱衣化验（杂牌军没抓到，交给法医去验骨架）
            return findByDNA(rawText, selectedText);
        }

        // 通过 map 反查 raw 的精确范围
        const rawStart = visibleMap[firstIdx][0];
        const rawEnd = visibleMap[firstIdx + selectedText.length - 1][1];

        // 严格版吸铁石：只吸装饰物（注释、标签、markdown 符、HTML 实体），链接/图片外壳挡在外面，遇任何其他字符停

        // 插上严格白名单吸铁石的电源！
        const left = expandStrictLeft(rawText, rawStart);
        const right = expandStrictRight(rawText, rawEnd);

        const fStart = rawStart - left;
        const fEnd = rawEnd + right;

        return packageResult(rawText, fStart, fEnd);
    }

    // ==================== 👑 终极架构：AST 笔记本与瞬移吸铁石 ====================

    let cachedRawForNotebook = '';
    let cachedNotebook = { jumpLeft: new Map(), jumpRight: new Map() };

    // 📓 1. 绘制全局高亮地图（笔记本）：一次性精准记录所有复杂装饰物的 [起点, 终点]
    function getDecorationNotebook(raw) {
        if (raw === cachedRawForNotebook) return cachedNotebook;

        const jumpLeft = new Map();
        const jumpRight = new Map();

        // 打入零宽钉子
        function record(start, end) {
            jumpRight.set(start, end);
            jumpLeft.set(end, start);
        }

        let i = 0;
        const skipTails = new Set();
        const tickState = { inCodeUntil: -1, inCodeCloseLen: 0 };

        while (i < raw.length) {

            // 0. 智能行内代码护盾（安全防卡死版）
            if (raw[i] === '`') {
                const nextI = skipBackticks(raw, i, tickState);
                if (nextI !== i) {
                    i = nextI;
                    continue;
                }
            }

            const inCode = i < tickState.inCodeUntil;

            // 1. HTML 注释 <!--...-->
            if (!inCode && raw.startsWith('<!--', i)) {
                const end = raw.indexOf('-->', i + 4);
                if (end !== -1) { record(i, end + 3); i = end + 3; }
                else { i = raw.length; } // 🛡️ 修复：未闭合注释直接跳到末尾，与 buildVisibleMap 行为对齐
                continue;
            }

            // 2. HTML 标签：无视嵌套换行
            if (!inCode && raw[i] === '<' && (/[a-zA-Z]/.test(raw[i + 1] || '') || (raw[i + 1] === '/' && /[a-zA-Z]/.test(raw[i + 2] || '')))) {
                const end = getHtmlTagEnd(raw, i);
                if (end !== -1) { record(i, end + 1); i = end + 1; continue; }
            }

            // 3. Markdown 图片：天平全吞
            if (!inCode && raw[i] === '!' && raw[i + 1] === '[') {
                const closeBracket = findBalanced(raw, i + 2, '[', ']');
                if (closeBracket !== -1 && raw[closeBracket + 1] === '(') {
                    const closeParen = findBalanced(raw, closeBracket + 2, '(', ')', true);
                    if (closeParen !== -1) { record(i, closeParen + 1); i = closeParen + 1; continue; }
                }
            }

            // 4. Markdown 链接：神级剥洋葱
            if (!inCode && raw[i] === '[') {
                const closeBracket = findBalanced(raw, i + 1, '[', ']');
                if (closeBracket !== -1 && raw[closeBracket + 1] === '(') {
                    const closeParen = findBalanced(raw, closeBracket + 2, '(', ')', true);
                    if (closeParen !== -1) {
                        record(i, i + 1); // 记录左前门[
                        record(closeBracket, closeParen + 1); // 记录右后院 ](url)
                        skipTails.add(closeBracket); // 发放通行证
                        i++; continue;
                    }
                }
            }

            // 4b. Markdown 链接尾部：一键跨越
            if (!inCode && raw[i] === ']' && raw[i + 1] === '(' && skipTails.has(i)) {
                const closeParen = findBalanced(raw, i + 2, '(', ')', true);
                if (closeParen !== -1) { i = closeParen + 1; continue; }
            }

            // 5. HTML 实体：老天爷鉴定版
            if (!inCode && raw[i] === '&') {
                const semi = raw.indexOf(';', i + 1);
                if (semi !== -1 && semi - i <= 35 && /^&[a-zA-Z0-9#]+;$/.test(raw.substring(i, semi + 1))) {
                    if (decodeEntity(raw.substring(i, semi + 1))) {
                        record(i, semi + 1); i = semi + 1; continue;
                    }
                }
            }
            i++;
        }

        cachedRawForNotebook = raw;
        cachedNotebook = { jumpLeft, jumpRight };
        return cachedNotebook;
    }

    // 🧲 选区吸附调度（给引擎二、三用）：
    //    选区头/尾【没带】标点 → 用引擎一的严格磁铁（只吸标签、格式符、实体、行首符号，不吸标点空格）
    //    选区头/尾【带了】标点 → 照旧用黑磁铁兜底全吸，只把最外侧多吸的空格退回去
    //    修复：选「apple」得到「 apple 」、选「她笑了」得到「：她笑了。」，改完空格 / 标点被吞
    function getEdgePunct(selectedText) {
        const chars = Array.from((selectedText || '').trim());
        const isWord = c => /[\p{L}\p{N}]/u.test(c);
        let h = 0;
        while (h < chars.length && !isWord(chars[h])) h++;
        let t = chars.length;
        while (t > h && !isWord(chars[t - 1])) t--;
        return { hasHead: h > 0, hasTail: t < chars.length };
    }

    function expandForSelection(raw, start, end, selectedText) {
        const edge = getEdgePunct(selectedText);
        let left, right;
        if (edge.hasHead) {
            left = expandBlackLeft(raw, start);
            while (left > 0 && (raw[start - left] === ' ' || raw[start - left] === '\t')) left--;
        } else {
            left = expandStrictLeft(raw, start);
        }
        if (edge.hasTail) {
            right = expandBlackRight(raw, end);
            while (right > 0 && (raw[end + right - 1] === ' ' || raw[end + right - 1] === '\t')) right--;
        } else {
            right = expandStrictRight(raw, end);
        }
        return { left, right };
    }

    // 🧲 2. 黑磁铁 (宽容)：查笔记本瞬移，并顺手清理标点垃圾，遇【真实文字】或【换行】停
    function expandBlackLeft(raw, from) {
        const { jumpLeft } = getDecorationNotebook(raw);
        let pos = from;
        let absorbed = 0;
        while (pos > 0) {
            // 🛡️ 查地图：左脚跟踩到贴纸边界了吗？直接瞬移跨越！
            if (jumpLeft.has(pos)) {
                const start = jumpLeft.get(pos);
                // 🚨 AI 防洪闸：拒收 URL 装饰外壳，把一万字的网址死死挡在弹窗外！
                if (raw[start] === '[' || raw[start] === ']' || raw[start] === '!') break;

                absorbed += pos - start;
                pos = start;
                continue;
            }

            let charLen = 1;
            if (pos >= 2 && /[\uD800-\uDBFF]/.test(raw[pos - 2]) && /[\uDC00-\uDFFF]/.test(raw[pos - 1])) charLen = 2;
            const testChar = charLen === 2 ? raw[pos - 2] + raw[pos - 1] : raw[pos - 1];

            // 遇到有效文字或换行，立刻刹车
            if (testChar === '\n' || testChar === '\r') break;
            if (/[\p{L}\p{N}]/u.test(testChar)) break;

            absorbed += charLen;
            pos -= charLen;
        }
        return absorbed;
    }

    function expandBlackRight(raw, from) {
        const { jumpRight } = getDecorationNotebook(raw);
        let pos = from;
        let absorbed = 0;
        while (pos < raw.length) {
            // 🛡️ 查地图：右脚尖踩到贴纸起点了吗？直接瞬移跨越！
            if (jumpRight.has(pos)) {
                const end = jumpRight.get(pos);
                // 🚨 AI 防洪闸：拒收 URL 装饰外壳！
                if (raw[pos] === '[' || raw[pos] === ']' || raw[pos] === '!') break;

                absorbed += end - pos;
                pos = end;
                continue;
            }

            let charLen = 1;
            if (pos + 1 < raw.length && /[\uD800-\uDBFF]/.test(raw[pos]) && /[\uDC00-\uDFFF]/.test(raw[pos + 1])) charLen = 2;
            const testChar = charLen === 2 ? raw[pos] + raw[pos + 1] : raw[pos];

            if (testChar === '\n' || testChar === '\r') break;
            if (/[\p{L}\p{N}]/u.test(testChar)) break;

            absorbed += charLen;
            pos += charLen;
        }
        return absorbed;
    }

    // 🧲 3. 严格磁铁：极其洁癖！【只认】笔记本里的地图和排版符，遇普通字、标点、空格死死停住！
    function expandStrictLeft(raw, from) {
        const { jumpLeft } = getDecorationNotebook(raw);
        let pos = from;
        let absorbed = 0;
        while (pos > 0) {
            // 🛡️ 查地图瞬移
            if (jumpLeft.has(pos)) {
                const start = jumpLeft.get(pos);
                // 🚨 AI 防洪闸：拒收 URL 装饰外壳，把一万字的网址死死挡在弹窗外！
                if (raw[start] === '[' || raw[start] === ']' || raw[start] === '!') break;

                absorbed += pos - start;
                pos = start;
                continue;
            }

            const before = pos - 1;

            // 允许吸收零散的 Markdown 格式符 ** __ ~~ * _ `
            if (raw[before] === '*' || raw[before] === '_' || raw[before] === '~' || raw[before] === '`') {
                if (before > 0 && raw[before - 1] === raw[before] && raw[before] !== '`') {
                    absorbed += 2; pos -= 2; continue;
                }
                absorbed += 1; pos -= 1; continue;
            }

            // 👑 行首排版符一键切割 (标题 #, 引用 >, 列表 -, 1.)
            const lineStart = raw.lastIndexOf('\n', before);
            const linePrefix = raw.substring(lineStart === -1 ? 0 : lineStart + 1, pos);
            if (linePrefix.length > 0 && /^(?:\s|>|#|[-+*]|\d+\.)+$/.test(linePrefix)) {
                absorbed += linePrefix.length;
                pos -= linePrefix.length;
                continue;
            }

            break; // 遇到任何未经允许的标点、空格、文字，直接刹车！
        }
        return absorbed;
    }

    function expandStrictRight(raw, from) {
        const { jumpRight } = getDecorationNotebook(raw);
        let pos = from;
        let absorbed = 0;
        while (pos < raw.length) {
            // 🛡️ 查地图瞬移
            if (jumpRight.has(pos)) {
                const end = jumpRight.get(pos);
                // 🚨 AI 防洪闸：拒收 URL 装饰外壳！
                if (raw[pos] === '[' || raw[pos] === ']' || raw[pos] === '!') break;

                absorbed += end - pos;
                pos = end;
                continue;
            }

            // 允许吸收零散的 Markdown 格式符
            if (raw[pos] === '*' || raw[pos] === '_' || raw[pos] === '~' || raw[pos] === '`') {
                if (pos + 1 < raw.length && raw[pos + 1] === raw[pos] && raw[pos] !== '`') {
                    absorbed += 2; pos += 2; continue;
                }
                absorbed += 1; pos += 1; continue;
            }

            break; // 遇到正常文字、标点、空格，直接停
        }
        return absorbed;
    }

    // ==================== 事件与悬浮铅笔 ====================

    let currentMesidForPencil = null;

    // 1. 在页面上悄悄建一个小铅笔 ✏️
    let $pencil = $parentDoc.find('#st-tank-pencil');
    if (!$pencil.length) {
        $pencil = $(`
            <div id="st-tank-pencil" style="
                position: fixed;
                z-index: 2147483647;
                width: 38px; height: 38px;
                background: var(--SmartThemeBlurTintColor, rgba(50,50,50,0.8));
                border: 1px solid var(--SmartThemeBorderColor, rgba(255,255,255,0.2));
                border-radius: 50%;
                display: flex; align-items: center; justify-content: center;
                font-size: 18px; cursor: pointer;
                box-shadow: 0 4px 12px rgba(0,0,0,0.4);
                backdrop-filter: blur(10px);
                transition: transform 0.1s ease;
            ">✏️</div>
        `).appendTo($parentDoc.find('body'));
        $pencil.hide();

        // 按下铅笔时的缩放动画，手感拉满（加入 tankScale 命名空间防误杀）
        $pencil.on('mousedown.tankScale touchstart.tankScale', function(e) {
            e.preventDefault();
            $(this).css('transform', 'scale(0.9)');
        });
        $pencil.on('mouseup.tankScale touchend.tankScale', function() { $(this).css('transform', 'scale(1)'); });
    }

    // 在外面备用一个倒计时秒表
    let pencilTimeout = null;

    // 5. 滚动防脱轨保护：只要页面一滚，立刻收起铅笔！
    $parentDoc.find('#chat').off('scroll.nuyoahPencil').on('scroll.nuyoahPencil', function() {
        clearTimeout(pencilTimeout); // 彻底掐死潜伏待发的定时器
        if ($pencil[0].style.display !== 'none') {
            $pencil.hide();
        }
    });

    // 2. 选词变化监听：高级防抖版 (所见即所得)
    $parentDoc.off('selectionchange.nuyoah').on('selectionchange.nuyoah', function() {
        // 🚨 核心体验 1：只要系统侦测到选区还在变化，立刻把铅笔藏起来，绝不碍眼！
        $pencil.hide();

        // 我们把倒计时清零，重新开始数
        clearTimeout(pencilTimeout);

        const sel = window.parent.getSelection();
        const text = sel ? sel.toString().trim() : '';

        // 如果选区被点没了，保持隐藏，直接下班
        if (!text || sel.rangeCount === 0) {
            savedSelection = '';
            currentMesidForPencil = null;
            return;
        }

        // 🚨 核心体验 2：启动倒计时。
        // 等底下的数字 (520毫秒) 到了，确认用户手指停稳了，再计算坐标呼出铅笔！
        pencilTimeout = setTimeout(() => {
            // 🌟 实时存活校验：防止在倒计时期间选区被用户点没，引发越界崩溃！
            if (!sel || sel.rangeCount === 0) return;

            savedSelection = text;

            // 找这串字在哪个楼层里
            const range = sel.getRangeAt(0);
            const $mes = $(range.startContainer).closest('.mes');
            if (!$mes.length) return;
            const mesid = +$mes.attr('mesid');
            if (isNaN(mesid)) return;
            if (isMesGenerating(mesid)) return; // 这层还在写，不出铅笔，免得改到一半被覆盖

            currentMesidForPencil = mesid;

            // 📏 获取最后一行文字的物理边界坐标
            const rects = range.getClientRects();
            if (rects.length === 0) return;
            const lastRect = rects[rects.length - 1];

            // (这里是你之前的完美间距设置)
            let x = lastRect.right + 15;
            let y = lastRect.top + (lastRect.height / 2) - 19;

            // 🛡️ 智能防越界与原生菜单避让系统（终极UX）
            const screenWidth = window.parent.innerWidth;
            const screenHeight = window.parent.innerHeight;

            if (x + 40 > screenWidth) {
                // 🕵️ 侦测选区在屏幕的上下半区
                if (lastRect.top < screenHeight / 2) {
                    // 📍 选区在上半屏：原生菜单会出现在下边，铅笔机智躲到【右上】
                    x = lastRect.right - 38;
                    y = lastRect.top - 42; // 悬浮在文字正上方
                    // 极限防卡死：如果字在屏幕绝对最顶端，稍往下压防止跑到屏幕外
                    if (y < 5) y = 5;
                } else {
                    // 📍 选区在下半屏：原生菜单会出现在上边，铅笔机智躲到【右下】
                    x = lastRect.right - 38;
                    y = lastRect.bottom + 12; // 悬浮在文字正下方
                    // 极限防卡死：如果字在屏幕绝对最底端，稍往上提防止掉出屏幕外
                    if (y + 40 > screenHeight) y = screenHeight - 45;
                }
            }

            // 🚨 用 display: flex 显形，维持你的 Emoji 完美居中！
            $pencil.css({ left: x + 'px', top: y + 'px', display: 'flex' });
        }, 520); // 👈 小铅笔弹出时间
    });

    // 3. 点击小铅笔：呼出超级手术刀弹窗！
    $pencil.off('click.nuyoah touchend.nuyoah').on('click.nuyoah touchend.nuyoah', function(e) {
        e.preventDefault();
        e.stopPropagation();

        $pencil.hide(); // 点击瞬间隐藏铅笔

        if (savedSelection && currentMesidForPencil !== null) {
            if (isMesGenerating(currentMesidForPencil)) return; // 铅笔出来后才开始生成的情况
            const msgObj = getMessageObj(currentMesidForPencil);
            const rawText = msgObj ? msgObj.mes : null;

            if (rawText === undefined || rawText === null) {
                window.parent.alert('⚠️ 底层通讯中断：找不到聊天记录数据！');
                return;
            }

            const result = findInRaw(rawText, savedSelection);

            // 传参呼出弹窗
            showSurgeryPopup(currentMesidForPencil, rawText, result);

            // 打扫战场：这句一执行，手机上烦人的原生蓝框直接消失，干净清爽！
            window.parent.getSelection().removeAllRanges();
            savedSelection = '';
        }
    });

    // 4. 选词期间拦截 swipe 翻页（你刚才发明的绝杀防滑代码，原封不动保留！）
    $parentDoc.find('#chat').off('touchmove.nuyoahNoSwipe').on('touchmove.nuyoahNoSwipe', '.mes_text', function(e) {
        const sel = window.parent.getSelection();
        if (sel && sel.toString().length > 0) {
            e.stopPropagation();
            if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
        }
    });

    // ==================== 弹窗与回填引擎 ====================

    function showSurgeryPopup(mesid, rawText, extractObj) {
        $parentDoc.find('#ultra-surgery-mask').remove();
        const $chat = $parentDoc.find('#chat');
        const scrollBefore = $chat.scrollTop();

        const isError = typeof extractObj === 'string';
        const rawResultText = isError ? extractObj : extractObj.text;

        // 🌟 探测这条消息（当前 swipe）有没有后悔药
        const historyArr = getHistory(getMessageObj(mesid));
        const hasHistory = historyArr.length > 0;


// 🌟 頂部按鈕（改用 flex 排成一列，避免手機窄屏與標題重疊）
        const historyBtnUI = hasHistory
            ? `<div id="tank-history-btn" title="查看历史版本" style="position:relative; cursor:pointer; width:36px; height:36px; display:flex; align-items:center; justify-content:center; background:transparent; border:none; color:var(--SmartThemeEmColor); border-radius:10px; font-size:16px; transition:all 0.2s; user-select:none;"> <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="position:relative; left:1px; top:1px;"><polyline points="3 4 3 9 8 9"></polyline><path d="M4.5 15a8 8 0 1 0 2-11.5L3 9"></path><line x1="12" y1="8" x2="12" y2="12.5"></line><line x1="12" y1="12.5" x2="15" y2="15"></line></svg>
<span style="position:absolute; top:-4px; right:-4px; min-width:16px; height:16px; padding:0 4px; background:var(--SmartThemeEmColor); color:var(--SmartThemeBlurTintColor); border-radius:8px; font-size:10px; font-weight:700; display:flex; align-items:center; justify-content:center; border:1.5px solid var(--SmartThemeBlurTintColor);">${historyArr.length}</span></div>`
            : '';

        const broomBtnUI = isError ? '' : `<div id="tank-clear-btn" title="清空编辑框（不会保存）" style="cursor:pointer; width:36px; height:36px; display:flex; align-items:center; justify-content:center; background:transparent; border:none; color:var(--SmartThemeEmColor); border-radius:10px; transition:all 0.2s; user-select:none;"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="position:relative; top:-1px;"><path d="M18.2 4L15.4 10.4"/><path d="M11.2 12.7C12.2 8.4 19 10.3 18.2 14.6Z"/><path d="M11.2 12.7Q8.8 15.1 5.8 16.9Q11.2 19.6 16.4 20.1Q18.6 17.7 18.2 14.6"/><path d="M10.1 18.7L11.7 16.3M13.5 19.6L15 17.2"/><path fill="currentColor" stroke="none" d="M9 3.9Q9.7 5.4 11.2 6.1Q9.7 6.8 9 8.3Q8.3 6.8 6.8 6.1Q8.3 5.4 9 3.9ZM6.25 8.3Q6.72 9.28 7.7 9.75Q6.72 10.22 6.25 11.2Q5.78 10.22 4.8 9.75Q5.78 9.28 6.25 8.3Z"/></svg></div>`;

        // 🔁 詞彙替換按鈕（排在清空編輯框左邊）
        const replaceBtnUI = isError ? '' : `<div id="tank-replace-btn" title="全文词汇替换" style="cursor:pointer; width:36px; height:36px; display:flex; align-items:center; justify-content:center; background:transparent; border:none; color:var(--SmartThemeEmColor); border-radius:10px; transition:all 0.2s; user-select:none;"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path></svg></div>`;

        const replaceBarUI = isError ? '' : `
            <div id="tank-replace-bar" class="tank-rep-bar">
                <div class="tank-rep-row">
                 <button id="tank-rep-case" class="tank-rep-case" type="button" title="区分大小写（默认不区分）">Aa</button>
                 <input id="tank-rep-find" class="tank-rep-input" type="text" placeholder="原词" autocomplete="off" />
                 <span class="tank-rep-label">替换为</span>
                 <input id="tank-rep-with" class="tank-rep-input" type="text" placeholder="留空则是删除" autocomplete="off" />
             </div>
                <div id="tank-rep-controls" class="tank-rep-controls" style="display:none;">
                    <button id="tank-rep-fraction" class="tank-rep-fraction" type="button" title="点击切换全文预览 / 划词编辑框">0/0</button>
                    <div class="tank-rep-nav">
                        <button id="tank-rep-prev" class="tank-rep-tri" type="button" title="上一个"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><polygon points="16 4 6 12 16 20 16 4"/></svg></button>
                        <button id="tank-rep-next" class="tank-rep-tri" type="button" title="下一个"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><polygon points="8 4 18 12 8 20 8 4"/></svg></button>
                    </div>
                    <button id="tank-rep-all" class="tank-rep-all" type="button">全部替换</button>
                </div>
            </div>
        `;

        const $mask = $(`
        <div id="ultra-surgery-mask" style="position:fixed;top:0;left:0;width:100vw;height:100vh;background:rgba(0,0,0,0.6);z-index:2147483647;display:flex;align-items:center;justify-content:center;">
            <div style="position:relative; width:90%; max-width:500px; background:var(--SmartThemeBlurTintColor); border:2px solid var(--SmartThemeBorderColor); border-radius:15px; backdrop-filter:blur(10px); padding:20px; box-shadow:0 10px 40px var(--black50a); display:flex; flex-direction:column; gap:12px;">
                <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
                    <div style="font-size:13px; font-weight:bold; opacity:0.7; color:var(--SmartThemeEmColor); white-space:nowrap;">💌 Nuyoah | 第 ${mesid} 楼</div>
                    <div id="tank-top-actions" style="display:flex; align-items:center; gap:4px;">
                        ${replaceBtnUI}
                        ${broomBtnUI}
                        ${historyBtnUI}
                    </div>
                </div>
                ${replaceBarUI}
                <textarea id="st-tank-editor" style="width:100%; background:var(--SmartThemeBlurTintColor); color:var(--SmartThemeBodyColor); border:1px solid var(--SmartThemeBorderColor); border-radius:8px; padding:12px; font-size:14px; line-height:1.6; outline:none; resize:none; font-family:inherit;">
${escapeHtml(rawResultText)}</textarea>
                <div id="tank-full-preview" class="tank-full-preview mes_text" style="display:none;"></div>
                
                <div id="tank-btn-group" style="display:flex; justify-content:center; gap:30px; margin-top:5px;">
                    ${isError ? '' : '<button id="tank-save-btn" style="background:transparent; color:#4ade80; border:none; padding:8px 28px; border-radius:8px; cursor:pointer; font-weight:bold; font-size:16px; box-shadow:none; min-width:90px;">确认</button>'}
                    <button id="tank-cancel-btn" style="background:transparent; color:var(--SmartThemeBodyColor); opacity:0.7; border:1px solid var(--SmartThemeBorderColor); padding:8px 28px; border-radius:8px; cursor:pointer; font-weight:bold; min-width:90px;">取消</button>
                </div>
            </div>
        </div>
    `).appendTo(window.parent.document.body);

        const $editor = $mask.find('#st-tank-editor');
        const $fullPreview = $mask.find('#tank-full-preview');

        // 📏 编辑框自动长高兜底：浏览器不支持 field-sizing（如 iOS 26.2 之前的 Safari）时，用 scrollHeight 撑高
        //    支持的浏览器上什么都不做；最高仍受 CSS 的 max-height 限制
        const supportsFieldSizing = !!(window.CSS && CSS.supports && CSS.supports('field-sizing', 'content'));
        function autoGrowEditor() {
            if (supportsFieldSizing) return;
            const el = $editor[0];
            if (!el || el.offsetParent === null) return; // 隐藏时量不到高度，等显示后再算
            el.style.height = 'auto';
            el.style.height = el.scrollHeight + 2 + 'px';
        }
        $editor.on('input', autoGrowEditor);
        autoGrowEditor();

        // 🔁 替換欄／預覽模式狀態（掛在這裡方便時光機進出時自動折疊與還原）
        let isReplaceBarOpen = false;
        let isPreviewMode = false;
        function foldReplaceBar() {
            isReplaceBarOpen = false;
            $mask.find('#tank-replace-bar').removeClass('is-open');
            $mask.find('#tank-replace-btn').removeClass('is-active');
        }

        // 🌟 时光机点击逻辑：L2 列表（搜索）+ L3 详情（Diff 荧光笔）
        if (hasHistory) {
        // ====== 助手函数 ======
            function _countMatches(text, query) {
                if (!query) return 0;
                const lowerText = text.toLowerCase();
                const lowerQuery = query.toLowerCase();
                let count = 0, pos = 0;
                while ((pos = lowerText.indexOf(lowerQuery, pos)) !== -1) { count++; pos += lowerQuery.length; }
                return count;
            }

            function _renderMatchedSummary(versionText, query) {
                const lowerText = versionText.toLowerCase();
                const lowerQuery = query.toLowerCase();
                const idx = lowerText.indexOf(lowerQuery);
                if (idx === -1) return '';

                // 👑 修复虫洞3：精准控制前后视距！前截 15，后截 30，组成完美 50 字护盾！
                const startPos = Math.max(0, idx - 15);
                // 🚨 加上被那个呆子遗忘的“后半身铡刀”！限制最多往后取 query长度 + 30个字
                const endPos = Math.min(versionText.length, idx + query.length + 30);

                const prefix = startPos > 0 ? '... ' : '';
                const suffix = endPos < versionText.length ? ' ...' : ''; // 尾部也有优雅的省略号了！

                // 完美截取，绝不多给！防撑爆 UI！
                const fromMatch = versionText.substring(startPos, endPos);      // 物理原文截取
                const lowerFromMatch = lowerText.substring(startPos, endPos);   // 小写探针截取

                let html = prefix, pos = 0;
                while (true) {
                // 用小写探针寻找坐标
                    const found = lowerFromMatch.indexOf(lowerQuery, pos);
                    if (found === -1) {
                        html += escapeHtml(fromMatch.substring(pos)) + suffix; // 🚨 别忘了加上尾部省略号
                        break;
                    }

                    html += escapeHtml(fromMatch.substring(pos, found));
                    // 巧妙利用 found 索引截取物理原文，完美保留原文的真实大小写视觉格式！
                    html += `<mark>${escapeHtml(fromMatch.substring(found, found + query.length))}</mark>`;
                    pos = found + query.length;
                }
                return html;
            }

            // ====== 注入样式（v3 极客版 CSS）======
            if (!$parentDoc.find('#tank-timemachine-css').length) {
                $parentDoc.find('head').append(`
                <style id="tank-timemachine-css">
                    .icon-btn { background:transparent; border:none; width:32px; height:32px; display:inline-flex; align-items:center; justify-content:center; border-radius:8px; cursor:pointer; color:var(--SmartThemeBodyColor); opacity:0.65; transition:all 0.2s; padding:0; }
                    .icon-btn:hover, .icon-btn.is-active { opacity:1; }
                    .icon-btn:hover > svg { filter: drop-shadow(0 0 4px color-mix(in srgb, var(--SmartThemeBodyColor) 60%, transparent)); }
                    .icon-btn.is-active > svg { filter: drop-shadow(0 0 6px var(--SmartThemeEmColor)); color:var(--SmartThemeEmColor); }
                    .icon-btn.is-danger:hover > svg { filter: drop-shadow(0 0 6px rgba(239,68,68,0.8)); color:#ef4444; }
                    .icon-btn svg { display:block; transition:all 0.2s; }
                    
                    .small-circle { width:12px; height:12px; border-radius:50%; border:none; transition:background-color 1.2s ease-in-out; background:color-mix(in srgb, var(--SmartThemeBodyColor) 35%, transparent); animation:breathe-glow-off 3s ease-in-out infinite; }
                    .icon-btn.is-active .small-circle { background:var(--SmartThemeEmColor); animation:breathe-glow-on 2.5s ease-in-out infinite; }
                    @keyframes breathe-glow-on { 0%, 100% { box-shadow:0 0 4px color-mix(in srgb, var(--SmartThemeEmColor) 30%, transparent); } 50% { box-shadow:0 0 12px color-mix(in srgb, var(--SmartThemeEmColor) 75%, transparent); } }
                    @keyframes breathe-glow-off { 0%, 100% { box-shadow:0 0 2px color-mix(in srgb, var(--SmartThemeBodyColor) 10%, transparent); } 50% { box-shadow:0 0 8px color-mix(in srgb, var(--SmartThemeBodyColor) 40%, transparent); } }

                    .geek-search { padding:0 14px; overflow:hidden; max-height:0; opacity:0; transition:max-height 0.3s ease, opacity 0.25s ease, padding 0.3s ease; }
                    .geek-search.is-open { max-height:80px; opacity:1; padding:8px 14px 10px; }
                    .geek-search-row { display:flex; align-items:center; gap:8px; }
                    .geek-input-wrap { flex:1; position:relative; min-width:0; }
                    .geek-search-input { width:100%; background:color-mix(in srgb, var(--SmartThemeBodyColor) 8%, transparent); border:1px solid var(--SmartThemeBorderColor); border-radius:50px; padding:6px 60px 6px 14px; color:var(--SmartThemeBodyColor); font-size:13px; outline:none; font-family:inherit; transition:border-color 0.3s, box-shadow 0.6s ease; }
                    .geek-search-input:focus { border-color:var(--SmartThemeEmColor); animation:breathe-glow-on 2.2s ease-in-out infinite; }
                    .geek-search-input::placeholder { color:var(--SmartThemeBodyColor); opacity:0.4; }
                    .geek-count { position:absolute; right:12px; top:50%; transform:translateY(-50%); font-size:11px; color:var(--SmartThemeBodyColor); opacity:0.6; pointer-events:none; }
                    .geek-count b { color:var(--SmartThemeEmColor); opacity:1; font-weight:600; }
                    .geek-nav { display:flex; align-items:center; gap:0; background:color-mix(in srgb, var(--SmartThemeBodyColor) 5%, transparent); border:1px solid var(--SmartThemeBorderColor); border-radius:50px; padding:2px; }
                    .geek-nav .icon-btn { width:26px; height:26px; border-radius:50%; }

                    .l2-topbar { display:flex; align-items:center; justify-content:space-between; padding-bottom:6px; }
                    .back-text-btn { background:transparent; border:none; color:var(--SmartThemeBodyColor); opacity:0.6; cursor:pointer; font-size:13px; padding:4px 6px; font-family:inherit; display:inline-flex; align-items:center; gap:4px; }
                    .back-text-btn:hover { opacity:1; }
                    .l2-title-center { font-size:15px; font-weight:600; color:var(--SmartThemeBodyColor); }
                    .search-wrap { position:relative; margin-bottom:10px; }
                    .search-wrap::before { content:''; position:absolute; left:11px; top:50%; transform:translateY(-50%); width:14px; height:14px; background:currentColor; -webkit-mask:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'><circle cx='11' cy='11' r='8'/><line x1='21' y1='21' x2='16.65' y2='16.65'/></svg>") center/contain no-repeat; opacity:0.5; pointer-events:none; }
                    .search-input { width:100%; background:color-mix(in srgb, var(--SmartThemeBodyColor) 8%, transparent); border:1px solid var(--SmartThemeBorderColor); border-radius:10px; padding:10px 12px 10px 34px; color:var(--SmartThemeBodyColor); font-size:14px; outline:none; transition:all 0.3s; }
                    .search-input:focus { border-color:var(--SmartThemeEmColor); animation:breathe-glow-on 2.2s ease-in-out infinite; }
                    .card-list { display:flex; flex-direction:column; gap:10px; max-height:360px; overflow-y:auto; padding-right:2px; }
                    .history-card { position:relative; background:color-mix(in srgb, var(--SmartThemeBodyColor) 4%, transparent); border:1px solid var(--SmartThemeBorderColor); border-radius:12px; padding:12px 14px 12px 46px; color:var(--SmartThemeBodyColor); cursor:pointer; transition:all 0.2s; }
                    .history-card:hover { background:color-mix(in srgb, var(--SmartThemeEmColor) 10%, transparent); border-color:var(--SmartThemeEmColor); transform:translateX(2px); }
                    .version-badge { position:absolute; left:12px; top:14px; width:24px; height:24px; border-radius:50%; background:var(--SmartThemeEmColor); color:var(--SmartThemeBlurTintColor); font-size:11px; font-weight:700; display:flex; align-items:center; justify-content:center; box-shadow:0 2px 6px color-mix(in srgb, var(--SmartThemeEmColor) 40%, transparent); }
                    .version-badge.v2 { opacity:0.65; box-shadow:0 2px 4px color-mix(in srgb, var(--SmartThemeEmColor) 22%, transparent); }
                    .version-badge.v3 { opacity:0.4; box-shadow:none; }
                    .card-timestamp { display:flex; align-items:center; gap:8px; font-size:12px; margin-bottom:5px; }
                    .relative-time { color:var(--SmartThemeEmColor); font-weight:600; }
                    .absolute-time { color:var(--SmartThemeBodyColor); opacity:0.5; font-size:11px; }
                    .match-count { margin-left:auto; color:var(--SmartThemeEmColor); font-size:11px; font-weight:600; padding:1px 7px; border-radius:999px; background:color-mix(in srgb, var(--SmartThemeEmColor) 18%, transparent); }
                    .card-summary { font-size:13px; line-height:1.65; word-break:break-word; max-height:calc(1.65em * 3); overflow:hidden; }
                    .card-summary mark { background:color-mix(in srgb, var(--SmartThemeEmColor) 50%, transparent); color:var(--SmartThemeBodyColor); border-radius:3px; padding:0 2px; font-weight:600; }

                    .l3-shell { display:flex; flex-direction:column; width:100%; }
                    .l3-header { display:flex; align-items:center; justify-content:space-between; padding:0 0 10px 0; border-bottom:1px solid var(--SmartThemeBorderColor); gap:10px; }
                    .l3-meta { display:flex; flex-direction:column; gap:2px; flex:1; min-width:0; }
                    .l3-meta .floor-info { color:var(--SmartThemeBodyColor); opacity:0.5; font-size:11px; }
                    .l3-tools { display:flex; align-items:center; gap:2px; }
                    .l3-subbar { display:flex; align-items:center; justify-content:space-between; padding:8px 0; gap:8px; }
                    .l3-mode-tag { font-size:11px; color:var(--SmartThemeBodyColor); opacity:0.55; }
                    .l3-mode-tag b { color:var(--SmartThemeEmColor); opacity:1; font-weight:600; }
                    
                    .l3-content { background:color-mix(in srgb, var(--SmartThemeBodyColor) 4%, transparent); border-radius:10px; padding:14px; font-size:13.5px; line-height:1.75; max-height:240px; overflow-y:auto; word-break:break-word; color:var(--SmartThemeBodyColor); margin-bottom:12px; }
                    .l3-content q::before, .l3-content q::after { content: ""; }
                    .l3-content.raw-mode { font-family: "SF Mono", "Menlo", "Consolas", monospace; white-space:pre-wrap; }
                    
                    .l3-content .search-match { background:color-mix(in srgb, var(--SmartThemeEmColor) 55%, transparent); color:var(--SmartThemeBodyColor); border-radius:3px; padding:0 2px; font-weight:600; }
                    .l3-content .search-match.current { background:var(--SmartThemeEmColor); color:var(--SmartThemeBlurTintColor); box-shadow:0 0 8px color-mix(in srgb, var(--SmartThemeEmColor) 60%, transparent); outline:1px solid var(--SmartThemeEmColor); }

                    .card-list::-webkit-scrollbar, .l3-content::-webkit-scrollbar { width: 4px; }
                    .card-list::-webkit-scrollbar-thumb, .l3-content::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--SmartThemeBodyColor) 15%, transparent); border-radius: 2px; }
                </style>
            `);
            }

            // ====== L3：详情预览（方案B：逐块隔离渲染 + 字词级精准高亮 + 改动跳转/仅看改动） ======
            function _showDetailView(snapIdx, passedSearchQuery = '') {
                const snap = historyArr[snapIdx];
                if (!snap) return;
                const oldText = snap.text || '';

                const curMsg = getMessageObj(mesid);
                const curText = curMsg ? (curMsg.mes || rawText) : rawText;

                const versionLabel = snapIdx === 0 ? '最近一次保存' : (snapIdx === 1 ? '上次保存前' : '最早一次');
                const parentDoc = window.parent.document;

                // 单独渲染单块 Markdown/HTML（各块完全隔离，彻底杜绝跨行标签/正则吞噬全楼）
                const _renderMd = (mdText) => renderMessageHtml(mdText, mesid);

                // 1. 智能切段：兼容 \r\n 及单行 <br> 排版，避免改一字炸整楼
                function _splitDiffUnits(text) {
                    const lines = (text || '').replace(/\r\n?/g, '\n').split('\n');
                    const units = [];
                    let inCodeBlock = false;

                    for (let idx = 0; idx < lines.length; idx++) {
                        const line = lines[idx];
                        const isLastLine = idx === lines.length - 1;
                        const trimmed = line.trim();

                        if (trimmed.startsWith('```')) {
                            inCodeBlock = !inCodeBlock;
                            if (trimmed.length >= 6 && trimmed.indexOf('```', 3) !== -1) inCodeBlock = !inCodeBlock;
                        }

                        if (!inCodeBlock && /<br\s*\/?>/i.test(line)) {
                            const parts = line.split(/((?:<br\s*\/?>)+)/i);
                            const subUnits = [];
                            let buf = '';
                            for (let p = 0; p < parts.length; p++) {
                                buf += parts[p];
                                if (p % 2 === 1) {
                                    subUnits.push(buf);
                                    buf = '';
                                }
                            }
                            if (buf) subUnits.push(buf);

                            for (let s = 0; s < subUnits.length; s++) {
                                const isLastSub = s === subUnits.length - 1;
                                units.push({ text: subUnits[s], sep: (isLastSub && !isLastLine) ? '\n' : '' });
                            }
                        } else {
                            units.push({ text: line, sep: isLastLine ? '' : '\n' });
                        }
                    }
                    return units;
                }

                // 2. 块级 LCS 对齐（先裁剪首尾相同块，极大提速）
                function _buildDiffOps(oldT, curT) {
                    const oldUnits = _splitDiffUnits(oldT);
                    const curUnits = _splitDiffUnits(curT);

                    const unitEq = (a, b) => {
                        const ta = a.text.trim(), tb = b.text.trim();
                        if (ta !== '' || tb !== '') return ta === tb;
                        return a.text === b.text;
                    };

                    let pre = 0;
                    const minLen = Math.min(oldUnits.length, curUnits.length);
                    while (pre < minLen && unitEq(oldUnits[pre], curUnits[pre])) pre++;

                    let eo = oldUnits.length - 1;
                    let ec = curUnits.length - 1;
                    while (eo >= pre && ec >= pre && unitEq(oldUnits[eo], curUnits[ec])) { eo--; ec--; }

                    const midOld = oldUnits.slice(pre, eo + 1);
                    const midCur = curUnits.slice(pre, ec + 1);

                    const diffItems = [];
                    for (let k = 0; k < pre; k++) diffItems.push({ type: 'same', unit: oldUnits[k] });

                    if (midOld.length === 0) {
                        midCur.forEach(u => diffItems.push({ type: 'add', unit: u }));
                    } else if (midCur.length === 0) {
                        midOld.forEach(u => diffItems.push({ type: 'del', unit: u }));
                    } else if (midOld.length * midCur.length > 400000) {
                        midOld.forEach(u => diffItems.push({ type: 'del', unit: u }));
                        midCur.forEach(u => diffItems.push({ type: 'add', unit: u }));
                    } else {
                        const m = midOld.length, n = midCur.length;
                        const lcs = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
                        for (let i = 1; i <= m; i++) {
                            for (let j = 1; j <= n; j++) {
                                if (unitEq(midOld[i - 1], midCur[j - 1])) lcs[i][j] = lcs[i - 1][j - 1] + 1;
                                else lcs[i][j] = Math.max(lcs[i - 1][j], lcs[i][j - 1]);
                            }
                        }
                        const midDiff = [];
                        let i = m, j = n;
                        while (i > 0 || j > 0) {
                            if (i > 0 && j > 0 && unitEq(midOld[i - 1], midCur[j - 1])) {
                                midDiff.unshift({ type: 'same', unit: midOld[i - 1] }); i--; j--;
                            } else if (j > 0 && (i === 0 || lcs[i][j - 1] >= lcs[i - 1][j])) {
                                midDiff.unshift({ type: 'add', unit: midCur[j - 1] }); j--;
                            } else {
                                midDiff.unshift({ type: 'del', unit: midOld[i - 1] }); i--;
                            }
                        }
                        diffItems.push(...midDiff);
                    }

                    for (let k = eo + 1; k < oldUnits.length; k++) diffItems.push({ type: 'same', unit: oldUnits[k] });

                    // 合并为有序块：same / change({ oldText, newText })
                    const ops = [];
                    let sameBuf = [], delBuf = [], addBuf = [], pendingBlank = [];

                    function joinUnits(arr) {
                        let s = '';
                        for (let k = 0; k < arr.length; k++) s += arr[k].text + (k < arr.length - 1 ? arr[k].sep : '');
                        return s;
                    }
                    function flushSame() {
                        if (sameBuf.length) { ops.push({ type: 'same', text: joinUnits(sameBuf) }); sameBuf = []; }
                    }
                    function flushChange() {
                        const oText = joinUnits(delBuf);
                        const nText = joinUnits(addBuf);
                        if (oText.trim() || nText.trim()) ops.push({ type: 'change', oldText: oText, newText: nText });
                        delBuf = []; addBuf = [];
                        if (pendingBlank.length) { sameBuf.push(...pendingBlank); pendingBlank = []; }
                    }

                    for (const item of diffItems) {
                        if (item.type === 'same') {
                            if (delBuf.length || addBuf.length) {
                                if (!item.unit.text.trim()) pendingBlank.push(item.unit);
                                else { flushChange(); sameBuf.push(item.unit); }
                            } else {
                                sameBuf.push(item.unit);
                            }
                        } else if (item.type === 'del') {
                            flushSame();
                            if (addBuf.length) flushChange();
                            else if (pendingBlank.length) { delBuf.push(...pendingBlank); pendingBlank = []; }
                            delBuf.push(item.unit);
                        } else if (item.type === 'add') {
                            flushSame();
                            if (pendingBlank.length) { if (addBuf.length) addBuf.push(...pendingBlank); pendingBlank = []; }
                            addBuf.push(item.unit);
                        }
                    }
                    flushChange();
                    flushSame();
                    return ops;
                }

                // 3. 段内字词级 Diff（中文按字、英文按词、Emoji 不截断）
                function _tokenizeText(str) {
                    const tokens = [];
                    const re = /[A-Za-z0-9_]+|\s+|[\s\S]/gu;
                    let m;
                    while ((m = re.exec(str)) !== null) {
                        tokens.push({ text: m[0], start: m.index, end: m.index + m[0].length });
                    }
                    return tokens;
                }

                function _mergeRanges(ranges) {
                    if (!ranges.length) return [];
                    const out = [ranges[0].slice()];
                    for (let k = 1; k < ranges.length; k++) {
                        const prev = out[out.length - 1];
                        if (ranges[k][0] <= prev[1]) prev[1] = Math.max(prev[1], ranges[k][1]);
                        else out.push(ranges[k].slice());
                    }
                    return out;
                }

                function _diffTextRanges(oldStr, newStr) {
                    if (!oldStr || !newStr || oldStr === newStr) return { delRanges: [], addRanges: [] };
                    const tokA = _tokenizeText(oldStr);
                    const tokB = _tokenizeText(newStr);

                    let p = 0;
                    const minLen = Math.min(tokA.length, tokB.length);
                    while (p < minLen && tokA[p].text === tokB[p].text) p++;

                    let sa = tokA.length - 1;
                    let sb = tokB.length - 1;
                    while (sa >= p && sb >= p && tokA[sa].text === tokB[sb].text) { sa--; sb--; }

                    const midA = tokA.slice(p, sa + 1);
                    const midB = tokB.slice(p, sb + 1);
                    if (!midA.length && !midB.length) return { delRanges: [], addRanges: [] };
                    if (!midA.length) return { delRanges: [], addRanges: [[midB[0].start, midB[midB.length - 1].end]] };
                    if (!midB.length) return { delRanges: [[midA[0].start, midA[midA.length - 1].end]], addRanges: [] };

                    if (midA.length * midB.length > 250000) {
                        return {
                            delRanges: [[midA[0].start, midA[midA.length - 1].end]],
                            addRanges: [[midB[0].start, midB[midB.length - 1].end]]
                        };
                    }

                    const m = midA.length, n = midB.length;
                    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
                    for (let i = 1; i <= m; i++) {
                        for (let j = 1; j <= n; j++) {
                            if (midA[i - 1].text === midB[j - 1].text) dp[i][j] = dp[i - 1][j - 1] + 1;
                            else dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
                        }
                    }

                    const delRanges = [], addRanges = [];
                    let i = m, j = n;
                    while (i > 0 || j > 0) {
                        if (i > 0 && j > 0 && midA[i - 1].text === midB[j - 1].text) {
                            i--; j--;
                        } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
                            addRanges.unshift([midB[j - 1].start, midB[j - 1].end]); j--;
                        } else {
                            delRanges.unshift([midA[i - 1].start, midA[i - 1].end]); i--;
                        }
                    }
                    return { delRanges: _mergeRanges(delRanges), addRanges: _mergeRanges(addRanges) };
                }

                // DOM 文本节点精准标红/标绿（不破坏任何 Markdown 加粗、斜体、图片标签）
                function _collectTextNodes(root) {
                    const walker = parentDoc.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
                    const nodes = [];
                    let full = '';
                    while (walker.nextNode()) {
                        const n = walker.currentNode;
                        const tag = n.parentNode && n.parentNode.tagName;
                        if (tag === 'SCRIPT' || tag === 'STYLE') continue;
                        const val = n.nodeValue || '';
                        if (!val) continue;
                        const start = full.length;
                        full += val;
                        nodes.push({ node: n, start, end: full.length });
                    }
                    return { nodes, full };
                }

                function _applyDomRanges(nodes, ranges, cls) {
                    if (!ranges.length) return;
                    for (const item of nodes) {
                        const hits = ranges.filter(([rs, re]) => re > item.start && rs < item.end);
                        if (!hits.length) continue;
                        const text = item.node.nodeValue;
                        const frag = parentDoc.createDocumentFragment();
                        let localPos = 0;
                        for (const [rs, re] of hits) {
                            const s = Math.max(0, rs - item.start);
                            const e = Math.min(text.length, re - item.start);
                            if (s > localPos) frag.appendChild(parentDoc.createTextNode(text.substring(localPos, s)));
                            const span = parentDoc.createElement('span');
                            span.className = cls;
                            span.textContent = text.substring(s, e);
                            frag.appendChild(span);
                            localPos = e;
                        }
                        if (localPos < text.length) frag.appendChild(parentDoc.createTextNode(text.substring(localPos)));
                        if (item.node.parentNode) item.node.parentNode.replaceChild(frag, item.node);
                    }
                }

                function _renderHighlightedRaw(str, ranges, cls) {
                    if (!ranges.length) return escapeHtml(str);
                    let out = '', pos = 0;
                    for (const [s, e] of ranges) {
                        if (s > pos) out += escapeHtml(str.substring(pos, s));
                        out += `<span class="${cls}">${escapeHtml(str.substring(s, e))}</span>`;
                        pos = e;
                    }
                    if (pos < str.length) out += escapeHtml(str.substring(pos));
                    return out;
                }

                // 4. 组装四份视图 HTML（前後 20 字精簡切片：<40 合併、>=40 拆獨立卡片、零省略號）
                const _countChars = (str) => Array.from(str).length;
                function _utf16LenFromStart(str, charLimit) {
                    let c = 0, off = 0;
                    for (const ch of str) {
                        if (c >= charLimit) break;
                        off += ch.length; c++;
                    }
                    return off;
                }
                function _utf16LenFromEnd(str, charLimit) {
                    const chars = Array.from(str);
                    if (chars.length <= charLimit) return str.length;
                    let off = 0;
                    for (let k = chars.length - charLimit; k < chars.length; k++) off += chars[k].length;
                    return off;
                }

                // 計算配對的改動區間並切出「普通正文 / 前後 20 字對比卡片」
                function _buildPairedSlices(oldStr, newStr, ctxLen = 20) {
                    if (oldStr === newStr) {
                        return oldStr ? [{ type: 'same', aStart: 0, aEnd: oldStr.length, bStart: 0, bEnd: newStr.length }] : [];
                    }
                    const tokA = _tokenizeText(oldStr);
                    const tokB = _tokenizeText(newStr);

                    let p = 0;
                    const minLen = Math.min(tokA.length, tokB.length);
                    while (p < minLen && tokA[p].text === tokB[p].text) p++;

                    let sa = tokA.length - 1;
                    let sb = tokB.length - 1;
                    while (sa >= p && sb >= p && tokA[sa].text === tokB[sb].text) { sa--; sb--; }

                    const midA = tokA.slice(p, sa + 1);
                    const midB = tokB.slice(p, sb + 1);

                    const rawOps = [];
                    if (p > 0) rawOps.push({ type: 'same', aStart: 0, aEnd: tokA[p - 1].end, bStart: 0, bEnd: tokB[p - 1].end });

                    if (midA.length && !midB.length) {
                        rawOps.push({ type: 'del', aStart: midA[0].start, aEnd: midA[midA.length - 1].end });
                    } else if (!midA.length && midB.length) {
                        rawOps.push({ type: 'add', bStart: midB[0].start, bEnd: midB[midB.length - 1].end });
                    } else if (midA.length && midB.length) {
                        if (midA.length * midB.length > 250000) {
                            rawOps.push({ type: 'del', aStart: midA[0].start, aEnd: midA[midA.length - 1].end });
                            rawOps.push({ type: 'add', bStart: midB[0].start, bEnd: midB[midB.length - 1].end });
                        } else {
                            const m = midA.length, n = midB.length;
                            const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
                            for (let i = 1; i <= m; i++) {
                                for (let j = 1; j <= n; j++) {
                                    if (midA[i - 1].text === midB[j - 1].text) dp[i][j] = dp[i - 1][j - 1] + 1;
                                    else dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
                                }
                            }
                            const midOps = [];
                            let i = m, j = n;
                            while (i > 0 || j > 0) {
                                if (i > 0 && j > 0 && midA[i - 1].text === midB[j - 1].text) {
                                    midOps.unshift({ type: 'same', aStart: midA[i - 1].start, aEnd: midA[i - 1].end, bStart: midB[j - 1].start, bEnd: midB[j - 1].end });
                                    i--; j--;
                                } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
                                    midOps.unshift({ type: 'add', bStart: midB[j - 1].start, bEnd: midB[j - 1].end });
                                    j--;
                                } else {
                                    midOps.unshift({ type: 'del', aStart: midA[i - 1].start, aEnd: midA[i - 1].end });
                                    i--;
                                }
                            }
                            rawOps.push(...midOps);
                        }
                    }

                    if (sa + 1 < tokA.length) {
                        rawOps.push({ type: 'same', aStart: tokA[sa + 1].start, aEnd: oldStr.length, bStart: tokB[sb + 1].start, bEnd: newStr.length });
                    }

                    // 合併成交替的 same / change 區塊
                    const blocks = [];
                    let curA = 0, curB = 0;
                    for (const op of rawOps) {
                        if (op.type === 'same') {
                            const last = blocks[blocks.length - 1];
                            if (last && last.type === 'same') { last.aEnd = op.aEnd; last.bEnd = op.bEnd; }
                            else blocks.push({ type: 'same', aStart: op.aStart, aEnd: op.aEnd, bStart: op.bStart, bEnd: op.bEnd });
                            curA = op.aEnd; curB = op.bEnd;
                        } else {
                            let last = blocks[blocks.length - 1];
                            if (!last || last.type !== 'change') {
                                last = { type: 'change', aStart: curA, aEnd: curA, bStart: curB, bEnd: curB };
                                blocks.push(last);
                            }
                            if (op.type === 'del') { last.aEnd = op.aEnd; curA = op.aEnd; }
                            else { last.bEnd = op.bEnd; curB = op.bEnd; }
                        }
                    }

                    // 間隔 < 40 字合併為同一組，>= 40 字拆成獨立組
                    const groups = [];
                    let pendingGap = null;
                    for (const b of blocks) {
                        if (b.type === 'same') {
                            if (groups.length) pendingGap = b;
                        } else {
                            if (groups.length && pendingGap && _countChars(oldStr.slice(pendingGap.aStart, pendingGap.aEnd)) < ctxLen * 2) {
                                const prev = groups[groups.length - 1];
                                prev.aEnd = b.aEnd;
                                prev.bEnd = b.bEnd;
                            } else {
                                groups.push({ aStart: b.aStart, aEnd: b.aEnd, bStart: b.bStart, bEnd: b.bEnd });
                            }
                            pendingGap = null;
                        }
                    }

                    if (!groups.length) {
                        return [{ type: 'same', aStart: 0, aEnd: oldStr.length, bStart: 0, bEnd: newStr.length }];
                    }

                    // 向左右各取 20 字，超出部分歸為普通正文（diff-same-block）
                    const slices = [];
                    let prevA = 0, prevB = 0;
                    for (let gi = 0; gi < groups.length; gi++) {
                        const g = groups[gi];
                        const leftAvail = oldStr.slice(prevA, g.aStart);
                        const leftTake = _utf16LenFromEnd(leftAvail, ctxLen);
                        const winAStart = g.aStart - leftTake;
                        const winBStart = g.bStart - leftTake;

                        if (winAStart > prevA) {
                            slices.push({ type: 'same', aStart: prevA, aEnd: winAStart, bStart: prevB, bEnd: winBStart });
                        }

                        const nextA = (gi + 1 < groups.length) ? groups[gi + 1].aStart : oldStr.length;
                        const rightAvail = oldStr.slice(g.aEnd, nextA);
                        const rightTake = _utf16LenFromStart(rightAvail, ctxLen);
                        const winAEnd = g.aEnd + rightTake;
                        const winBEnd = g.bEnd + rightTake;

                        slices.push({ type: 'card', aStart: winAStart, aEnd: winAEnd, bStart: winBStart, bEnd: winBEnd });
                        prevA = winAEnd;
                        prevB = winBEnd;
                    }
                    if (prevA < oldStr.length) {
                        slices.push({ type: 'same', aStart: prevA, aEnd: oldStr.length, bStart: prevB, bEnd: newStr.length });
                    }
                    return slices;
                }

                // 在已渲染的 DOM 上按文字區間安全切片（自動保留粗體/斜體/美化標籤與紅綠高亮）
                function _sliceDomRange(root, nodes, startOff, endOff) {
                    if (startOff >= endOff || !nodes.length) return '';
                    let sItem = null, eItem = null;
                    for (const item of nodes) {
                        if (!sItem && item.end > startOff) sItem = item;
                        if (item.start < endOff) eItem = item;
                    }
                    if (!sItem || !eItem) return '';
                    const sOff = Math.max(0, Math.min(sItem.node.nodeValue.length, startOff - sItem.start));
                    const eOff = Math.max(0, Math.min(eItem.node.nodeValue.length, endOff - eItem.start));
                    const range = parentDoc.createRange();
                    range.setStart(sItem.node, sOff);
                    range.setEnd(eItem.node, eOff);
                    let frag = range.cloneContents();
                    let anc = range.commonAncestorContainer;
                    if (anc.nodeType === 3) anc = anc.parentNode;
                    while (anc && anc !== root) {
                        const clone = anc.cloneNode(false);
                        clone.appendChild(frag);
                        frag = clone;
                        anc = anc.parentNode;
                    }
                    const wrap = parentDoc.createElement('div');
                    wrap.appendChild(frag);
                    return wrap.innerHTML;
                }

                const diffOps = _buildDiffOps(oldText, curText);
                const previewParts = [];
                const rawParts = [];

                for (const op of diffOps) {
                    if (op.type === 'same') {
                        const cleanSame = op.text.replace(/^\n+|\n+$/g, '');
                        if (!cleanSame.trim()) continue;
                        previewParts.push(`<div class="diff-same-block">${_renderMd(cleanSame)}</div>`);
                        rawParts.push(`<div class="diff-same-block">${escapeHtml(cleanSame)}</div>`);
                    } else {
                        const cleanOld = op.oldText.replace(/^\n+|\n+$/g, '');
                        const cleanNew = op.newText.replace(/^\n+|\n+$/g, '');
                        const hasOld = !!cleanOld.trim();
                        const hasNew = !!cleanNew.trim();

                        // ---- Raw 视图（前後 20 字切片） ----
                        if (hasOld && hasNew) {
                            const rawSlices = _buildPairedSlices(cleanOld, cleanNew, 20);
                            for (const sl of rawSlices) {
                                if (sl.type === 'same') {
                                    const sTxt = cleanOld.slice(sl.aStart, sl.aEnd);
                                    if (sTxt.trim()) rawParts.push(`<div class="diff-same-block">${escapeHtml(sTxt)}</div>`);
                                } else {
                                    const sOld = cleanOld.slice(sl.aStart, sl.aEnd);
                                    const sNew = cleanNew.slice(sl.bStart, sl.bEnd);
                                    const { delRanges, addRanges } = _diffTextRanges(sOld, sNew);
                                    rawParts.push(
                                        `<div class="diff-card">` +
                                        `<div class="diff-row diff-old"><div class="diff-tag"></div><div class="diff-content">${_renderHighlightedRaw(sOld, delRanges, 'diff-hl-del')}</div></div>` +
                                        `<div class="diff-row diff-new"><div class="diff-tag"></div><div class="diff-content">${_renderHighlightedRaw(sNew, addRanges, 'diff-hl-add')}</div></div>` +
                                        `</div>`
                                    );
                                }
                            }
                        } else if (hasOld) {
                            rawParts.push(`<div class="diff-card"><div class="diff-row diff-old"><div class="diff-tag"></div><div class="diff-content">${escapeHtml(cleanOld)}</div></div></div>`);
                        } else if (hasNew) {
                            rawParts.push(`<div class="diff-card"><div class="diff-row diff-new"><div class="diff-tag"></div><div class="diff-content">${escapeHtml(cleanNew)}</div></div></div>`);
                        }

                        // ---- Preview 视图（渲染後再按前後 20 字安全切片） ----
                        const trimTrailingBr = s => s.replace(/(?:<br\s*\/?>\s*)+$/i, '');
                        const oldMdHtml = hasOld ? _renderMd(trimTrailingBr(cleanOld)).trim() : '';
                        const newMdHtml = hasNew ? _renderMd(trimTrailingBr(cleanNew)).trim() : '';

                        if (hasOld && hasNew) {
                            if (oldMdHtml === newMdHtml) {
                                if (oldMdHtml) previewParts.push(`<div class="diff-same-block">${oldMdHtml}</div>`);
                            } else {
                                const divOld = parentDoc.createElement('div');
                                const divNew = parentDoc.createElement('div');
                                divOld.innerHTML = oldMdHtml;
                                divNew.innerHTML = newMdHtml;

                                const oldInfo = _collectTextNodes(divOld);
                                const newInfo = _collectTextNodes(divNew);
                                const { delRanges, addRanges } = _diffTextRanges(oldInfo.full, newInfo.full);

                                _applyDomRanges(oldInfo.nodes, delRanges, 'diff-hl-del');
                                _applyDomRanges(newInfo.nodes, addRanges, 'diff-hl-add');

                                const hasComplexMedia = !!(divOld.querySelector('img, table, details, svg, iframe') || divNew.querySelector('img, table, details, svg, iframe'));
                                if (hasComplexMedia || !oldInfo.full || !newInfo.full || oldInfo.full === newInfo.full) {
                                    previewParts.push(
                                        `<div class="diff-card">` +
                                        `<div class="diff-row diff-old"><div class="diff-tag"></div><div class="diff-content">${divOld.innerHTML}</div></div>` +
                                        `<div class="diff-row diff-new"><div class="diff-tag"></div><div class="diff-content">${divNew.innerHTML}</div></div>` +
                                        `</div>`
                                    );
                                } else {
                                    const styleHtml = Array.from(divNew.querySelectorAll('style')).map(s => s.outerHTML).join('');
                                    if (styleHtml) previewParts.push(styleHtml);

                                    const oldDomNodes = _collectTextNodes(divOld).nodes;
                                    const newDomNodes = _collectTextNodes(divNew).nodes;
                                    const domSlices = _buildPairedSlices(oldInfo.full, newInfo.full, 20);
                                    for (const sl of domSlices) {
                                        if (sl.type === 'same') {
                                            const sameHtml = _sliceDomRange(divNew, newDomNodes, sl.bStart, sl.bEnd);
                                            if (sameHtml.trim()) previewParts.push(`<div class="diff-same-block">${sameHtml}</div>`);
                                        } else {
                                            const oldSliceHtml = _sliceDomRange(divOld, oldDomNodes, sl.aStart, sl.aEnd);
                                            const newSliceHtml = _sliceDomRange(divNew, newDomNodes, sl.bStart, sl.bEnd);
                                            previewParts.push(
                                                `<div class="diff-card">` +
                                                `<div class="diff-row diff-old"><div class="diff-tag"></div><div class="diff-content">${oldSliceHtml}</div></div>` +
                                                `<div class="diff-row diff-new"><div class="diff-tag"></div><div class="diff-content">${newSliceHtml}</div></div>` +
                                                `</div>`
                                            );
                                        }
                                    }
                                }
                            }
                        } else if (hasOld) {
                            previewParts.push(`<div class="diff-card"><div class="diff-row diff-old"><div class="diff-tag"></div><div class="diff-content">${oldMdHtml}</div></div></div>`);
                        } else if (hasNew) {
                            previewParts.push(`<div class="diff-card"><div class="diff-row diff-new"><div class="diff-tag"></div><div class="diff-content">${newMdHtml}</div></div></div>`);
                        }
                    }
                }

                const diffPreviewHtml = previewParts.join('');
                const diffRawHtml = rawParts.join('\n');
                const pureOldPreviewHtml = _renderMd(oldText);
                const pureOldRawHtml = escapeHtml(oldText);

                const $historyView = $mask.find('#tank-history-view');
                $historyView.hide();

                const $detailView = $(`
                <style>
                    .diff-same-block > :first-child { margin-top: 0; }
                    .diff-same-block > :last-child { margin-bottom: 0; }
                    .diff-same-block + .diff-same-block { margin-top: 6px; }
                    .l3-content.mes_text { padding: 14px !important; margin: 0 0 12px 0 !important; max-width: none !important; width: auto !important; overflow-y: auto !important; }
                    .l3-content.raw-mode .diff-same-block { margin: 0; }
                    .l3-content.only-diff .diff-same-block { display: none !important; }

                    .diff-bar { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:5px 10px; margin-bottom:8px; background:color-mix(in srgb, var(--SmartThemeBodyColor) 5%, transparent); border:1px solid var(--SmartThemeBorderColor); border-radius:10px; font-size:12px; }
                    .diff-bar-left { display:flex; align-items:center; gap:6px; min-width:0; }
                    .diff-bar-count { color:var(--SmartThemeBodyColor); opacity:0.75; white-space:nowrap; }
                    .diff-bar-count b { color:var(--SmartThemeEmColor); opacity:1; font-weight:700; }
                    .diff-bar-nav { display:inline-flex; align-items:center; gap:0; background:color-mix(in srgb, var(--SmartThemeBodyColor) 5%, transparent); border:1px solid var(--SmartThemeBorderColor); border-radius:999px; padding:1px; }
                    .diff-bar-nav .icon-btn { width:22px; height:22px; border-radius:50%; }
                    .diff-bar-nav .icon-btn:disabled { opacity:0.25; cursor:not-allowed; }
                    .diff-pill-btn { background:transparent; border:1px solid var(--SmartThemeBorderColor); color:var(--SmartThemeBodyColor); opacity:0.75; font-size:11.5px; padding:3px 9px; border-radius:999px; cursor:pointer; font-family:inherit; transition:all 0.2s; white-space:nowrap; }
                    .diff-pill-btn:hover { opacity:1; border-color:var(--SmartThemeEmColor); }
                    .diff-pill-btn.is-active { opacity:1; background:color-mix(in srgb, var(--SmartThemeEmColor) 18%, transparent); border-color:var(--SmartThemeEmColor); color:var(--SmartThemeEmColor); font-weight:600; }
                    .diff-pill-btn:disabled { opacity:0.3; cursor:not-allowed; }

                    .diff-card { display:flex; flex-direction:column; gap:8px; margin:10px 0; padding:11px 13px; background:var(--SmartThemeBlurTintColor); border:1px solid var(--SmartThemeBorderColor); border-radius:14px; box-shadow:0 4px 14px color-mix(in srgb, var(--SmartThemeBodyColor) 8%, transparent); transition:border-color 0.25s, box-shadow 0.25s; }
                    .diff-card.is-focused { border-color:var(--SmartThemeEmColor); box-shadow:0 0 0 1px var(--SmartThemeEmColor), 0 4px 16px color-mix(in srgb, var(--SmartThemeEmColor) 22%, transparent); }
                    .diff-card .diff-row { display:flex; align-items:flex-start; gap:9px; }
                    .diff-card .diff-tag { flex-shrink:0; font-size:11.5px; font-weight:700; padding:2px 7px; border-radius:6px; line-height:1.5; margin-top:2px; user-select:none; }
                    .diff-card .diff-old .diff-tag { color:#e11d48; background:rgba(225,29,72,0.12); }
                    .diff-card .diff-new .diff-tag { color:#10b981; background:rgba(16,185,129,0.14); }
                    .diff-card .diff-old .diff-tag::before { content:'旧版'; }
                    .diff-card .diff-new .diff-tag::before { content:'当前'; }
                    .diff-card .diff-old:only-child .diff-tag::before { content:'已删'; }
                    .diff-card .diff-new:only-child .diff-tag::before { content:'新增'; }
                    .diff-card .diff-content { flex:1; min-width:0; word-break:break-word; }
                    .diff-card .diff-content > :first-child { margin-top:0; }
                    .diff-card .diff-content > :last-child { margin-bottom:0; }

                    /* 改前/改后对比时：未改文字保持清晰可读，仅精准标红/标绿真正变动的字词 */
                    .diff-card .diff-old .diff-content { opacity:0.72; }
                    .diff-card .diff-old:only-child .diff-content { opacity:0.55; text-decoration:line-through; text-decoration-color:rgba(225,29,72,0.65); text-decoration-thickness:1.5px; }
                    .diff-card .diff-new:only-child .diff-content { font-weight:600; }

                    .diff-hl-del { background:rgba(225,29,72,0.16); color:#e11d48; text-decoration:line-through; text-decoration-color:rgba(225,29,72,0.75); text-decoration-thickness:1.5px; border-radius:3px; padding:0 2px; }
                    .diff-hl-add { background:rgba(16,185,129,0.18); color:#10b981; font-weight:700; border-radius:3px; padding:0 2px; }
                                        .l3-typo { overflow:hidden; max-height:0; opacity:0; padding:0 2px; transition:max-height 0.3s ease, opacity 0.25s ease, padding 0.3s ease; }
                    .l3-typo.is-open { max-height:120px; opacity:1; padding:10px 2px 2px; }
                    .l3-typo-row { display:flex; align-items:center; gap:10px; margin-bottom:8px; }
                    .l3-typo-label { flex:0 0 auto; font-size:12px; color:var(--SmartThemeBodyColor); opacity:0.7; }
                    .l3-typo-row input[type="range"] { flex:1; min-width:0; }
                    .l3-typo-num { flex:0 0 auto; width:58px; background:color-mix(in srgb, var(--SmartThemeBodyColor) 8%, transparent); border:1px solid var(--SmartThemeBorderColor); border-radius:8px; padding:4px 6px; color:var(--SmartThemeBodyColor); font-size:13px; text-align:center; outline:none; font-family:inherit; -moz-appearance:textfield; }
                    .l3-typo-num:focus { border-color:var(--SmartThemeEmColor); }
                    .l3-typo-num::-webkit-outer-spin-button, .l3-typo-num::-webkit-inner-spin-button { -webkit-appearance:none; margin:0; }
                    
                </style>
                <div id="tank-detail-view" class="l3-shell">
                    <div class="l3-header">
                        <div class="l3-meta">
                            <span class="relative-time">${versionLabel}</span>
                            <span class="floor-info">第 ${mesid} 楼 · 历史记录 ${snapIdx + 1}</span>
                        </div>
                        <div class="l3-tools">
                                                    <button id="tank-l3-typo-btn" class="icon-btn" title="字号与行距">
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>
                            </button>
                            
                            <button id="tank-l3-toggle" class="icon-btn is-active" title="关闭 Preview (显示源码)">
                                <div class="small-circle"></div>
                            </button>
                            <button id="tank-l3-copy" class="icon-btn" title="纯净复制 (仅提取纯净历史版本)">
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
                            </button>
                            <button id="tank-detail-back-btn" class="icon-btn is-danger" title="返回列表">
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                            </button>
                        </div>
                    </div>
                    <div id="tank-l3-typo" class="l3-typo">
                        <div class="l3-typo-row">
                            <span class="l3-typo-label">字号</span>
                            <input id="tank-fs-range" type="range" min="10" max="24" step="0.5">
                            <input id="tank-fs-num" class="l3-typo-num" type="number" min="10" max="24" step="0.5" inputmode="decimal">
                        </div>
                        <div class="l3-typo-row">
                            <span class="l3-typo-label">行距</span>
                            <input id="tank-lh-range" type="range" min="1" max="3" step="0.05">
                            <input id="tank-lh-num" class="l3-typo-num" type="number" min="1" max="3" step="0.05" inputmode="decimal">
                        </div>
                    </div>
                    
                    <div class="l3-subbar">
                        <span class="l3-mode-tag" id="tank-mode-text">模式：<b>Preview</b></span>
                        <div style="display:flex; align-items:center; gap:2px;">
                            <button id="tank-highlight-toggle" class="icon-btn is-active" title="荧光笔（改前改后对比）">
                                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/></svg>
                            </button>
                            <button id="tank-search-toggle" class="icon-btn" title="在正文中搜索">
                                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                            </button>
                        </div>
                    </div>

                    <div id="tank-diff-bar" class="diff-bar">
                        <div class="diff-bar-left">
                            <span id="tank-diff-count" class="diff-bar-count">共 <b>0</b> 处改动</span>
                            <div class="diff-bar-nav">
                                <button id="tank-diff-prev" class="icon-btn" title="上一处改动"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg></button>
                                <button id="tank-diff-next" class="icon-btn" title="下一处改动"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></button>
                            </div>
                        </div>
                        <button id="tank-only-diff-toggle" class="diff-pill-btn" title="折叠未改动段落，只看改动卡片">仅看改动</button>
                    </div>

                    <div id="tank-geek-search" class="geek-search">
                        <div class="geek-search-row">
                            <div class="geek-input-wrap">
                                <input id="tank-search-input" class="geek-search-input" type="text" placeholder="搜索关键字..." style="padding-right: 85px;" />
                                <div style="position:absolute; right:12px; top:50%; transform:translateY(-50%); display:flex; align-items:center; gap:4px;">
                                    <span class="geek-count" id="tank-search-count" style="position:static; transform:none;"><b>0</b> / 0</span>
                                    <button id="tank-search-clear" class="icon-btn" title="清空" style="display:none; width:22px; height:22px; padding:2px; margin-right:-4px;">
                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                                    </button>
                                </div>
                            </div>
                            <div class="geek-nav">
                                <button id="tank-search-prev" class="icon-btn" title="上一个"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg></button>
                                <button id="tank-search-next" class="icon-btn" title="下一个"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></button>
                            </div>
                        </div>
                    </div>

                    <div id="tank-detail-content" class="l3-content mes_text">${diffPreviewHtml}</div>

                    <div style="display:flex; justify-content:center; margin-top:4px;">
                        <button id="tank-restore-btn" style="background:transparent; color:#ef4444; border:1px solid rgba(239,68,68,0.5); padding:9px 26px; border-radius:9px; cursor:pointer; font-weight:600; font-size:14px; min-width:96px; transition:all 0.2s;">恢复此历史版本</button>
                    </div>
                </div>
            `).insertAfter($editor);

                let isPreview = true;
                let highlightOn = true;
                let onlyDiff = false;
                let diffCards = [];
                let currentDiffIdx = -1;

                let searchMatches = [];
                let currentMatchIdx = -1;
                const $searchInput = $detailView.find('#tank-search-input');
                const $searchCount = $detailView.find('#tank-search-count');
                const $searchClear = $detailView.find('#tank-search-clear');
                const $content = $detailView.find('#tank-detail-content');
                const $diffBar = $detailView.find('#tank-diff-bar');
                const $diffCount = $detailView.find('#tank-diff-count');
                const $diffPrev = $detailView.find('#tank-diff-prev');
                const $diffNext = $detailView.find('#tank-diff-next');
                const $onlyDiffBtn = $detailView.find('#tank-only-diff-toggle');

                function getCurrentBaseHtml() {
                    if (highlightOn) return isPreview ? diffPreviewHtml : diffRawHtml;
                    return isPreview ? pureOldPreviewHtml : pureOldRawHtml;
                }

                function refreshDiffBar(resetFocus = false) {
                    if (resetFocus) currentDiffIdx = -1;
                    if (!highlightOn) {
                        $diffBar.hide();
                        $content.removeClass('only-diff');
                        diffCards = [];
                        return;
                    }
                    $diffBar.css('display', 'flex');
                    diffCards = $content.find('.diff-card').toArray();
                    const total = diffCards.length;

                    if (total === 0) {
                        $diffCount.html('与当前版本无差异');
                        $diffPrev.prop('disabled', true);
                        $diffNext.prop('disabled', true);
                        $onlyDiffBtn.prop('disabled', true).removeClass('is-active');
                        $content.removeClass('only-diff');
                    } else {
                        $diffPrev.prop('disabled', false);
                        $diffNext.prop('disabled', false);
                        $onlyDiffBtn.prop('disabled', false).toggleClass('is-active', onlyDiff);
                        $content.toggleClass('only-diff', onlyDiff);
                        if (currentDiffIdx >= 0 && currentDiffIdx < total) {
                            $diffCount.html(`<b>${currentDiffIdx + 1}</b> / ${total} 处改动`);
                            $(diffCards[currentDiffIdx]).addClass('is-focused');
                        } else {
                            $diffCount.html(`共 <b>${total}</b> 处改动`);
                        }
                    }
                }

                function jumpToDiff(idx) {
                    if (!diffCards.length) return;
                    currentDiffIdx = (idx + diffCards.length) % diffCards.length;
                    $content.find('.diff-card').removeClass('is-focused');
                    const card = diffCards[currentDiffIdx];
                    $(card).addClass('is-focused');
                    let p = card.parentNode;
                    while (p && p !== $content[0]) {
                        if (p.tagName === 'DETAILS' && !p.open) p.open = true;
                        p = p.parentNode;
                    }
                    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    $diffCount.html(`<b>${currentDiffIdx + 1}</b> / ${diffCards.length} 处改动`);
                }

                function renderCurrentView() {
                    $content.toggleClass('raw-mode', !isPreview).toggleClass('mes_text', isPreview).html(getCurrentBaseHtml());
                    refreshDiffBar(true);
                    if ($searchInput.val()) $searchInput.trigger('input');
                }

                refreshDiffBar(true);

                // 改动上下跳转 & 仅看改动开关
                $diffNext.on('click', (e) => {
                    e.stopPropagation();
                    if (!diffCards.length) return;
                    jumpToDiff(currentDiffIdx < 0 ? 0 : currentDiffIdx + 1);
                });
                $diffPrev.on('click', (e) => {
                    e.stopPropagation();
                    if (!diffCards.length) return;
                    jumpToDiff(currentDiffIdx < 0 ? diffCards.length - 1 : currentDiffIdx - 1);
                });
                $onlyDiffBtn.on('click', (e) => {
                    e.stopPropagation();
                    if (!diffCards.length) return;
                    onlyDiff = !onlyDiff;
                    $onlyDiffBtn.toggleClass('is-active', onlyDiff);
                    $content.toggleClass('only-diff', onlyDiff);
                    if ($searchInput.val()) $searchInput.trigger('input');
                });

                // Preview / Raw 切换
                $detailView.find('#tank-l3-toggle').on('click', function(e) {
                    e.stopPropagation();
                    isPreview = !isPreview;
                    $(this).toggleClass('is-active', isPreview);
                    $detailView.find('#tank-mode-text').html(isPreview ? '模式：<b>Preview</b>' : '模式：<b>Raw Text</b>');
                    clearSearch();
                    renderCurrentView();
                });
                                // ⚙️ 字号 / 行距调节（数值在本页面内记住，刷新页面后恢复默认）
                window.nuyoahL3Typo = window.nuyoahL3Typo || { fs: 13.5, lh: 1.75 };
                const _typo = window.nuyoahL3Typo;
                function _applyTypo() {
                    $content.css({ 'font-size': _typo.fs + 'px', 'line-height': _typo.lh });
                }
                function _bindTypo(key, rangeSel, numSel, min, max) {
                    const $range = $detailView.find(rangeSel);
                    const $num = $detailView.find(numSel);
                    $range.val(_typo[key]);
                    $num.val(_typo[key]);
                    // 拖滑动条：数值框跟着变
                    $range.on('input', function() {
                        _typo[key] = parseFloat(this.value);
                        $num.val(_typo[key]);
                        _applyTypo();
                    });
                    // 手动输入：输到合法范围内就实时生效，输一半（空、超范围）先不动
                    $num.on('input', function() {
                        const v = parseFloat(this.value);
                        if (isNaN(v) || v < min || v > max) return;
                        _typo[key] = v;
                        $range.val(v);
                        _applyTypo();
                    });
                    // 输完离开输入框：超范围夹回边界，空值恢复当前值
                    $num.on('change', function() {
                        let v = parseFloat(this.value);
                        if (isNaN(v)) v = _typo[key];
                        v = Math.min(max, Math.max(min, v));
                        _typo[key] = v;
                        $num.val(v);
                        $range.val(v);
                        _applyTypo();
                    });
                }
                _bindTypo('fs', '#tank-fs-range', '#tank-fs-num', 10, 24);
                _bindTypo('lh', '#tank-lh-range', '#tank-lh-num', 1, 3);
                _applyTypo();

                // ⚙️ 齿轮：展开 / 收起调节面板
                $detailView.find('#tank-l3-typo-btn').on('click', function(e) {
                    e.stopPropagation();
                    const $panel = $detailView.find('#tank-l3-typo');
                    const open = !$panel.hasClass('is-open');
                    $panel.toggleClass('is-open', open);
                    $(this).toggleClass('is-active', open);
                });

                // 🖍️ 荧光笔开关：开灯=新旧对比卡片，关灯=纯净历史版本
                $detailView.find('#tank-highlight-toggle').on('click', function(e) {
                    e.stopPropagation();
                    highlightOn = !highlightOn;
                    $(this).toggleClass('is-active', highlightOn);
                    clearSearch();
                    renderCurrentView();
                });

                // 👑 复制按钮（提取纯净历史版本）
                $detailView.find('#tank-l3-copy').on('click', async function(e) {
                    e.stopPropagation();
                    const $btn = $(this);
                    const $svg = $btn.find('svg');
                    let textToCopy = '';

                    if (isPreview) {
                        const temp = parentDoc.createElement('div');
                        temp.innerHTML = pureOldPreviewHtml;
                        const detailNodes = temp.querySelectorAll('details');
                        for (let i = 0; i < detailNodes.length; i++) detailNodes[i].open = true;
                        temp.style.cssText = 'position:fixed;left:-99999px;top:0;';
                        parentDoc.body.appendChild(temp);
                        textToCopy = temp.innerText || temp.textContent || oldText;
                        parentDoc.body.removeChild(temp);
                    } else {
                        textToCopy = oldText;
                    }

                    let success = false;
                    const isSecure = window.parent.isSecureContext || window.isSecureContext || false;
                    const hasModernApi = !!(window.parent.navigator && window.parent.navigator.clipboard && window.parent.navigator.clipboard.writeText);

                    const ta = parentDoc.createElement('textarea');
                    ta.value = textToCopy;
                    ta.readOnly = true;
                    ta.style.cssText = 'position:fixed;top:0;left:-9999px;';
                    parentDoc.body.appendChild(ta);
                    ta.focus();
                    ta.setSelectionRange(0, textToCopy.length);
                    try { success = parentDoc.execCommand('copy'); } catch (err) {}
                    parentDoc.body.removeChild(ta);

                    if (!success && isSecure && hasModernApi) {
                        try {
                            await window.parent.navigator.clipboard.writeText(textToCopy);
                            success = true;
                        } catch (e) {}
                    }

                    $svg.css('color', success ? '#10b981' : '#ef4444');
                    clearTimeout($btn.data('color-timer'));
                    const timer = setTimeout(() => $svg.css('color', ''), 800);
                    $btn.data('color-timer', timer);
                });

                function clearSearch() {
                    searchMatches = [];
                    currentMatchIdx = -1;
                    $searchCount.html('<b>0</b> / 0');
                    $searchClear.hide();
                    $content.html(getCurrentBaseHtml());
                    refreshDiffBar(false);
                }

                $searchClear.on('click', function(e) {
                    e.stopPropagation();
                    $searchInput.val('');
                    clearSearch();
                    $searchInput.focus();
                });

                function updateSearchNav() {
                    $content.find('.search-match').removeClass('current');
                    if (currentMatchIdx >= 0 && currentMatchIdx < searchMatches.length) {
                        const el = searchMatches[currentMatchIdx];
                        $(el).addClass('current');
                        let p = el.parentNode;
                        while (p && p !== $content[0]) {
                            if (p.tagName === 'DETAILS' && !p.open) p.open = true;
                            p = p.parentNode;
                        }
                        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        $searchCount.html(`<b>${currentMatchIdx + 1}</b> / ${searchMatches.length}`);
                    }
                }

                // 👑 终极 X 光搜索引擎（自动适配仅看改动 / 关灯模式）
                $searchInput.on('input', function() {
                    const query = $(this).val();
                    if (!query) { clearSearch(); return; }

                    $searchClear.css('display', 'flex');
                    $content.html(getCurrentBaseHtml());
                    refreshDiffBar(false);

                    const lowerQuery = query.toLowerCase();
                    const qLen = query.length;
                    const targetDoc = $content[0].ownerDocument || parentDoc;
                    const walker = targetDoc.createTreeWalker($content[0], NodeFilter.SHOW_TEXT, null, false);
                    const textNodes = [];
                    while (walker.nextNode()) textNodes.push(walker.currentNode);

                    textNodes.forEach(node => {
                        const text = node.nodeValue;
                        if (!text || !text.trim()) return;
                        const pNode = node.parentNode;
                        if (pNode && pNode.classList && pNode.classList.contains('diff-tag')) return;
                        if (highlightOn && onlyDiff && pNode && pNode.closest && pNode.closest('.diff-same-block')) return;

                        const lowerText = text.toLowerCase();
                        let idx = lowerText.indexOf(lowerQuery);
                        if (idx !== -1) {
                            const frag = targetDoc.createDocumentFragment();
                            let lastIdx = 0;
                            while (idx !== -1) {
                                frag.appendChild(targetDoc.createTextNode(text.substring(lastIdx, idx)));
                                const span = targetDoc.createElement('span');
                                span.className = 'search-match';
                                span.textContent = text.substring(idx, idx + qLen);
                                frag.appendChild(span);
                                lastIdx = idx + qLen;
                                idx = lowerText.indexOf(lowerQuery, lastIdx);
                            }
                            frag.appendChild(targetDoc.createTextNode(text.substring(lastIdx)));
                            pNode.replaceChild(frag, node);
                        }
                    });

                    searchMatches = $content.find('.search-match').toArray();
                    if (searchMatches.length > 0) { currentMatchIdx = 0; updateSearchNav(); }
                    else { currentMatchIdx = -1; $searchCount.html('<b>0</b> / 0'); }
                });

                $detailView.find('#tank-search-next').on('click', () => {
                    if (!searchMatches.length) return;
                    currentMatchIdx = (currentMatchIdx + 1) % searchMatches.length;
                    updateSearchNav();
                });
                $detailView.find('#tank-search-prev').on('click', () => {
                    if (!searchMatches.length) return;
                    currentMatchIdx = (currentMatchIdx - 1 + searchMatches.length) % searchMatches.length;
                    updateSearchNav();
                });

                $searchInput.on('keydown', function(e) {
                    if (e.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter' || e.keyCode === 13) {
                        e.preventDefault();
                        if (e.shiftKey) $detailView.find('#tank-search-prev').click();
                        else $detailView.find('#tank-search-next').click();
                    }
                });

                $detailView.find('#tank-search-toggle').on('click', function(e) {
                    e.stopPropagation();
                    $(this).toggleClass('is-active');
                    const $wrap = $detailView.find('#tank-geek-search');
                    if ($(this).hasClass('is-active')) {
                        $wrap.addClass('is-open');
                        setTimeout(() => $searchInput.focus(), 300);
                    } else {
                        $wrap.removeClass('is-open');
                        $searchInput.val('');
                        clearSearch();
                    }
                });

                if (passedSearchQuery) {
                    $detailView.find('#tank-geek-search').addClass('is-open');
                    $detailView.find('#tank-search-toggle').addClass('is-active');
                    $searchInput.val(passedSearchQuery);
                    setTimeout(() => $searchInput.trigger('input'), 50);
                }

                $detailView.find('#tank-detail-back-btn').on('click', () => {
                    $detailView.remove();
                    $historyView.show();
                });

                $detailView.find('#tank-restore-btn').on('click', async () => {
                    if (isMesGenerating(mesid)) { window.parent.alert('⏳ 这层正在生成中，等生成完再恢复，免得被新内容覆盖。'); return; }
                    const proceed = window.parent.confirm(`⚠️ 即将把当前楼层覆盖为此版本（${versionLabel}）！\n\n确认恢复？`);
                    if (!proceed) return;

                    const targetMsg = getMessageObj(mesid);
                    if (!targetMsg) { window.parent.alert('❌ 系统底层找不到该消息！'); $mask.remove(); return; }

                    // 💾 恢复前先把"当前状态"也快照进栈，给用户留反悔余地
                    pushHistory(targetMsg, targetMsg.mes);

                    await applyMessageUpdate(mesid, oldText, $parentDoc.find('#chat').scrollTop());
                    $mask.remove();
                    window.parent.alert(`✨ 已恢复到「${versionLabel}」！`);
                });
            }

            // ====== L2：历史列表（带一键关闭与联动搜索） ======
            function _showHistoryView() {
foldReplaceBar(); // 進歷史自動折疊替換欄（保留標紅與輸入）
                $editor.hide();
                $fullPreview.hide();
                $mask.find('#tank-btn-group').hide();
                $mask.find('#tank-top-actions').hide();

                const $historyView = $(`
                <div id="tank-history-view" class="l3-shell" style="gap:8px;">
                    <div class="l2-topbar">
                        <button id="tank-history-back" class="back-text-btn">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>返回编辑
                        </button>
                        <span class="l2-title-center"> <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-4.5px; margin-right:4px;"><polyline points="3 4 3 9 8 9"></polyline><path d="M4.5 15a8 8 0 1 0 2-11.5L3 9"></path><line x1="12" y1="8" x2="12" y2="12.5"></line><line x1="12" y1="12.5" x2="15" y2="15"></line></svg>
历史版本</span>
                        <!-- 👑 修复问题5：新增的超快捷一键关闭弹窗 ❌ -->
                        <button id="tank-history-close" class="icon-btn is-danger" title="关闭弹窗" style="width:26px; height:26px; padding:3px;">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                        </button>
                    </div>
                    <div class="search-wrap">
                        <input id="tank-search" class="search-input" type="text" placeholder="搜索此贴历史版本记录..." />
                    </div>
                    <div id="tank-card-list" class="card-list"></div>
                </div>
            `).insertAfter($editor);

                const $list = $historyView.find('#tank-card-list');
                const $search = $historyView.find('#tank-search');

                function _renderCards(query) {
                    $list.empty();
                    const q = (query || '').trim();
                    let visibleCount = 0;
                    const totalCount = historyArr.length;

                    historyArr.forEach((snap, idx) => {
                        const versionText = snap.text || '';
                        const matches = q ? _countMatches(versionText, q) : 0;
                        if (q && matches === 0) return;

                        const summaryHtml = q ? _renderMatchedSummary(versionText, q) : escapeHtml(versionText);

                        const now = Date.now();
                        const diffMin = Math.max(0, Math.floor((now - (snap.time || now)) / 60000));
                        let relTime = diffMin < 1 ? '刚刚' : (diffMin < 60 ? `${diffMin} 分钟前` : (diffMin < 1440 ? `${Math.floor(diffMin / 60)} 小时前` : '更早'));
                        if (idx === 0) relTime = '最近保存';

                        const dateObj = new Date(snap.time || now);
                        const absTime = `${dateObj.getHours().toString().padStart(2,'0')}:${dateObj.getMinutes().toString().padStart(2,'0')}`;

                        const badgeClass = idx === 0 ? '' : (idx === 1 ? ' v2' : ' v3');
                        const matchHtml = q ? `<span class="match-count">命中 ${matches}</span>` : '';

                        const $card = $(`
                        <div class="history-card" data-idx="${idx}">
                            <div class="version-badge${badgeClass}">${idx + 1}</div>
                            <div class="card-timestamp">
                                <span class="relative-time">${relTime}</span>
                                <span class="absolute-time">${absTime}</span>
                                ${matchHtml}
                            </div>
                            <div class="card-summary">${summaryHtml}</div>
                        </div>
                    `);

                        // 👑 把 L2 输入框里的关键词打包快递给 L3 详情页！
                        $card.on('click', () => _showDetailView(idx, $search.val().trim()));

                        $list.append($card);
                        visibleCount++;
                    });

                    if (q && visibleCount === 0) {
                        $list.append(`<div style="text-align:center; padding:36px 0; color:var(--SmartThemeBodyColor); opacity:0.5; font-size:13px;"><span style="font-size:32px; display:block; margin-bottom:10px;">🔍</span>未找到包含 "${escapeHtml(q)}" 的记录</div>`);
                    } else if (q && visibleCount < totalCount) {
                        $list.append(`<div style="opacity:0.45; text-align:center; font-size:12px; padding:10px 0; color:var(--SmartThemeBodyColor);">${totalCount - visibleCount} 个版本未命中</div>`);
                    }
                }

                $search.on('input', () => _renderCards($search.val()));

                // 绑定两个关闭动作
                    $historyView.find('#tank-history-back').on('click', () => {
                    $historyView.remove();
                    if (isPreviewMode) $fullPreview.show();
                    else { $editor.show(); autoGrowEditor(); }
                    $mask.find('#tank-btn-group').show();
                    $mask.find('#tank-top-actions').show();
                });
                $historyView.find('#tank-history-close').on('click', () => {
                    $mask.remove();
                });

                _renderCards('');
            }

            $mask.find('#tank-history-btn').on('click', _showHistoryView);
        }

// ==================== 🔁 全文詞彙替換引擎（渲染版預覽＋上下文對齊） ====================
        let currentMatches = [];
        let currentIdx = -1;
        let selectedSet = new Set();
        let isAllReplaceActive = false;
        let isCaseSensitive = false;
        let preAllReplaceSnapshot = null;
        let lastDraftFull = isError ? '' : rawText;

        const $replaceBtn = $mask.find('#tank-replace-btn');
        const $replaceBar = $mask.find('#tank-replace-bar');
        const $repCase = $mask.find('#tank-rep-case');
        const $repFind = $mask.find('#tank-rep-find');
        const $repWith = $mask.find('#tank-rep-with');
        const $repControls = $mask.find('#tank-rep-controls');
        const $repFraction = $mask.find('#tank-rep-fraction');
        const $repPrev = $mask.find('#tank-rep-prev');
        const $repNext = $mask.find('#tank-rep-next');
        const $repAll = $mask.find('#tank-rep-all');
        const $saveBtn = $mask.find('#tank-save-btn');


        function _commonSuffixLen(a, b) {
            let i = a.length - 1, j = b.length - 1, c = 0;
            while (i >= 0 && j >= 0 && a[i] === b[j]) { i--; j--; c++; }
            return c;
        }
        function _commonPrefixLen(a, b) {
            const n = Math.min(a.length, b.length);
            let c = 0;
            while (c < n && a[c] === b[c]) c++;
            return c;
        }

        // 將「渲染後 DOM 命中」與「原文安全座標」做單調上下文對齊，100% 防正則增刪造成替換錯位
        function buildRenderedReplacePreview(fullText, query, caseSensitive = false) {
         const rawRes = findReplaceMatches(fullText, query, caseSensitive);
            const rawMatches = rawRes.matches;
            const visStr = rawRes.scan.str;

            const renderedHtml = renderMessageHtml(fullText, mesid);
            const parentDoc = window.parent.document;
            const tempDiv = parentDoc.createElement('div');
            tempDiv.innerHTML = renderedHtml;

            if (!query || !rawMatches.length) {
                return { html: tempDiv.innerHTML, matches: [] };
            }

            const walker = parentDoc.createTreeWalker(tempDiv, NodeFilter.SHOW_TEXT, null, false);
            const tNodes = [];
            let domFull = '';
            while (walker.nextNode()) {
                const n = walker.currentNode;
                const p = n.parentNode;
                const tag = p && p.tagName;
                if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA') continue;
                const val = n.nodeValue || '';
                if (!val) continue;
                const inCodeTag = !!(p && p.closest && p.closest('code, pre'));
                tNodes.push({ node: n, text: val, globalStart: domFull.length, inCodeTag });
                domFull += val;
            }

const domHits = [];
         const re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'g' : 'gi');
         for (let ni = 0; ni < tNodes.length; ni++) {
             const item = tNodes[ni];
             re.lastIndex = 0;
             let m;
             while ((m = re.exec(item.text)) !== null) {
                 const idx = m.index;
                 const mLen = m[0].length;
                 if (mLen === 0) break;
                 const gStart = item.globalStart + idx;
                 const gEnd = gStart + mLen;
                 domHits.push({
                     nodeIdx: ni,
                     localStart: idx,
                     localEnd: idx + mLen,
                     inCodeTag: item.inCodeTag,
                     dnaBefore: getDOMDNA(domFull.slice(Math.max(0, gStart - 24), gStart)).slice(-12),
                     dnaAfter: getDOMDNA(domFull.slice(gEnd, Math.min(domFull.length, gEnd + 24))).slice(0, 12)
                 });
             }
         }

            if (!domHits.length) {
                return { html: tempDiv.innerHTML, matches: [] };
            }

            const rawCtx = rawMatches.map(m => ({
                dnaBefore: getDOMDNA(visStr.slice(Math.max(0, m.visStart - 24), m.visStart)).slice(-12),
                dnaAfter: getDOMDNA(visStr.slice(m.visEnd, Math.min(visStr.length, m.visEnd + 24))).slice(0, 12)
            }));

            function pairScore(d, r) {
                const suf = _commonSuffixLen(d.dnaBefore, r.dnaBefore);
                const pre = _commonPrefixLen(d.dnaAfter, r.dnaAfter);
                const maxB = Math.min(d.dnaBefore.length, r.dnaBefore.length);
                const maxA = Math.min(d.dnaAfter.length, r.dnaAfter.length);
                const maxTotal = maxB + maxA;
                if (maxTotal === 0) return 100;
                const okB = maxB === 0 || suf >= Math.min(3, maxB);
                const okA = maxA === 0 || pre >= Math.min(3, maxA);
                if (okB && okA) return 100 + suf + pre;
                if (suf + pre >= Math.min(4, maxTotal)) return 50 + suf + pre;
                return -1;
            }

            const D = domHits.length, R = rawMatches.length;
            const paired = [];

            if (D * R <= 50000) {
                const dp = Array.from({ length: D + 1 }, () => new Int32Array(R + 1));
                for (let i = 1; i <= D; i++) {
                    for (let j = 1; j <= R; j++) {
                        let best = Math.max(dp[i - 1][j], dp[i][j - 1]);
                        const sc = pairScore(domHits[i - 1], rawCtx[j - 1]);
                        if (sc > 0) {
                            const cand = dp[i - 1][j - 1] + sc;
                            if (cand > best) best = cand;
                        }
                        dp[i][j] = best;
                    }
                }
                let i = D, j = R;
                while (i > 0 && j > 0) {
                    const sc = pairScore(domHits[i - 1], rawCtx[j - 1]);
                    if (sc > 0 && dp[i][j] === dp[i - 1][j - 1] + sc) {
                        paired.push({ domIdx: i - 1, rawIdx: j - 1 });
                        i--; j--;
                    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
                        i--;
                    } else {
                        j--;
                    }
                }
                paired.reverse();
            } else {
                let rCursor = 0;
                for (let i = 0; i < D && rCursor < R; i++) {
                    for (let j = rCursor; j < Math.min(R, rCursor + 20); j++) {
                        if (pairScore(domHits[i], rawCtx[j]) > 0) {
                            paired.push({ domIdx: i, rawIdx: j });
                            rCursor = j + 1;
                            break;
                        }
                    }
                }
            }

            const verifiedMatches = [];
            const hitsByNode = new Map();
            paired.forEach((p, matchIdx) => {
                const dh = domHits[p.domIdx];
                const rm = rawMatches[p.rawIdx];
                const isCode = !!(rm.isCode || dh.inCodeTag);
                verifiedMatches.push({
                    rawStart: rm.rawStart,
                    rawEnd: rm.rawEnd,
                    isCode
                });
                if (!hitsByNode.has(dh.nodeIdx)) hitsByNode.set(dh.nodeIdx, []);
                hitsByNode.get(dh.nodeIdx).push({
                    localStart: dh.localStart,
                    localEnd: dh.localEnd,
                    matchIdx,
                    isCode
                });
            });

            hitsByNode.forEach((list, nodeIdx) => {
                const item = tNodes[nodeIdx];
                const text = item.text;
                const frag = parentDoc.createDocumentFragment();
                let cur = 0;
                for (const h of list) {
                    if (h.localStart > cur) frag.appendChild(parentDoc.createTextNode(text.slice(cur, h.localStart)));
                    const span = parentDoc.createElement('span');
                    span.className = h.isCode ? 'tank-rep-hit is-code' : 'tank-rep-hit';
                    span.dataset.idx = String(h.matchIdx);
                    if (h.isCode) span.title = '代码块内：需手动点击';
                    const origText = text.slice(h.localStart, h.localEnd);
                 span.dataset.orig = origText;
                 span.textContent = origText;
                    frag.appendChild(span);
                    cur = h.localEnd;
                }
                if (cur < text.length) frag.appendChild(parentDoc.createTextNode(text.slice(cur)));
                if (item.node.parentNode) item.node.parentNode.replaceChild(frag, item.node);
            });

            return { html: tempDiv.innerHTML, matches: verifiedMatches };
        }

        // 組合「套用了劃詞編輯框目前內容的草稿全文」
        function buildDraftFullText() {
            if (isError) return { fullText: rawText, missingTokens: 0, editorChanged: false, detokenizedLen: 0 };
            const newText = $editor.val();
            if (newText === rawResultText) {
                return { fullText: rawText, missingTokens: 0, editorChanged: false, detokenizedLen: extractObj.end - extractObj.start };
            }
            let missingTokens = 0;
            if (extractObj.tokens) {
                for (const tokenId of extractObj.tokens.keys()) {
                    if (!newText.includes(tokenId)) missingTokens++;
                }
            }
            const detokenizedText = detokenize(newText, extractObj.tokens);
            const fullText = rawText.substring(0, extractObj.start) + detokenizedText + rawText.substring(extractObj.end);
            return { fullText, missingTokens, editorChanged: true, detokenizedLen: detokenizedText.length };
        }

        function updateConfirmLabel() {
            if (!$saveBtn.length) return;
            const n = selectedSet.size;
            $saveBtn.text(n > 0 ? `确认 (含 ${n} 处替换)` : '确认');
        }

        function scrollToMatch(idx) {
            if (idx < 0 || !isPreviewMode) return;
            const box = $fullPreview[0];
            if (!box) return;
            const el = box.querySelector(`.tank-rep-hit[data-idx="${idx}"]`);
            if (!el) return;
            // 若命中在收起的 <details> 裡，自動展開再定位到頂端
            let p = el.parentNode;
            while (p && p !== box) {
                if (p.tagName === 'DETAILS' && !p.open) p.open = true;
                p = p.parentNode;
            }
            const elRect = el.getBoundingClientRect();
            const boxRect = box.getBoundingClientRect();
            box.scrollTop += (elRect.top - boxRect.top) - 10;
        }

        function refreshPreviewHighlights(shouldScroll = false) {
            const q = $repFind.val();
            const repVal = $repWith.val();
            const spans = $fullPreview[0] ? $fullPreview[0].querySelectorAll('.tank-rep-hit') : [];
            for (const sp of spans) {
                const i = Number(sp.dataset.idx);
                const isSel = selectedSet.has(i);
                sp.classList.toggle('is-selected', isSel);
                sp.classList.toggle('is-current', !isSel && i === currentIdx);
                sp.classList.toggle('is-del', isSel && repVal === '');
                const orig = sp.dataset.orig ?? q;
             sp.textContent = isSel ? (repVal === '' ? orig : repVal) : orig;
            }
            if (shouldScroll && currentIdx >= 0) scrollToMatch(currentIdx);
        }

        function setPreviewMode(on, jumpFirst = false) {
            isPreviewMode = on;
            $repFraction.toggleClass('is-preview', on);
            if (on) {
                $editor.hide();
                $fullPreview.show();
                if (jumpFirst && currentMatches.length > 0) {
                    currentIdx = 0;
                    refreshPreviewHighlights(true);
                } else {
                    refreshPreviewHighlights(currentIdx >= 0);
                }
            } else {
                $fullPreview.hide();
                $editor.show();
                autoGrowEditor();
            }
            refreshReplaceUI();
        }

        function refreshReplaceUI() {
            const total = currentMatches.length;
            const curDisp = total > 0 && currentIdx >= 0 ? currentIdx + 1 : 0;
            $repFraction.text(`${curDisp}/${total}`);
            $repAll.toggleClass('is-active', isAllReplaceActive);
            updateConfirmLabel();
        }

        function runReplaceSearch(resetSelection = true) {
            const q = $repFind.val();
            if (!q) {
             currentMatches = [];
             currentIdx = -1;
             selectedSet.clear();
             isAllReplaceActive = false;
             preAllReplaceSnapshot = null;
             $repControls.hide();
             if (isPreviewMode) {
                 const { fullText } = buildDraftFullText();
                 $fullPreview.html(renderMessageHtml(fullText, mesid));
             } else {
                 $fullPreview.empty();
             }
             updateConfirmLabel();
             return;
         }

            const { fullText } = buildDraftFullText();
            const res = buildRenderedReplacePreview(fullText, q, isCaseSensitive);
            currentMatches = res.matches;

            if (resetSelection) {
                selectedSet.clear();
                isAllReplaceActive = false;
                preAllReplaceSnapshot = null;
                currentIdx = currentMatches.length > 0 ? 0 : -1;
            } else if (currentIdx >= currentMatches.length) {
                currentIdx = currentMatches.length > 0 ? 0 : -1;
            }

            $repControls.css('display', 'flex');
            $fullPreview.html(res.html);
            refreshPreviewHighlights(isPreviewMode && currentIdx >= 0);
            refreshReplaceUI();
        }

        if (!isError) {
            // 展開 / 折疊替換欄（展開直接進全文預覽；折疊切回選詞編輯框，並保留所有已標紅項目到點確認）
         $replaceBtn.on('click', (e) => {
             e.stopPropagation();
             isReplaceBarOpen = !isReplaceBarOpen;
             $replaceBar.toggleClass('is-open', isReplaceBarOpen);
             $replaceBtn.toggleClass('is-active', isReplaceBarOpen);
             if (!isReplaceBarOpen) {
                 if (isPreviewMode) setPreviewMode(false);
             } else {
                 if (!$repFind.val()) {
                     const { fullText } = buildDraftFullText();
                     $fullPreview.html(renderMessageHtml(fullText, mesid));
                     setPreviewMode(true, false);
                     setTimeout(() => $repFind.focus(), 50);
                 } else {
                     setPreviewMode(true, false);
                 }
             }
         });

            // 繁體輸入法（IME）防抖：選字完成再搜
            let isFindComposing = false;
            $repFind.on('compositionstart', () => { isFindComposing = true; });
            $repFind.on('compositionend', () => { isFindComposing = false; runReplaceSearch(true); });
            $repFind.on('input', () => { if (!isFindComposing) runReplaceSearch(true); });

            // 修改「替換為」時，已標紅的預覽字即時刷新
         $repWith.on('input', () => {
             if (currentMatches.length > 0) refreshPreviewHighlights(false);
         });

         // Aa 大小寫開關（默認不區分；點亮字變綠為嚴格區分大小寫）
         $repCase.on('click', (e) => {
             e.stopPropagation();
             isCaseSensitive = !isCaseSensitive;
             $repCase.toggleClass('is-active', isCaseSensitive);
             if ($repFind.val()) runReplaceSearch(true);
         });

            // 點擊分數：切換 全文預覽框 ↔ 劃詞編輯框（進全文預覽永遠跳到第 1 條）
            $repFraction.on('click', (e) => {
                e.stopPropagation();
                if (!isPreviewMode) {
                    if (currentMatches.length === 0) return;
                    setPreviewMode(true, true);
                } else {
                    setPreviewMode(false);
                }
            });

            // 上一個（左空心三角，循環）
            $repPrev.on('click', (e) => {
                e.stopPropagation();
                if (currentMatches.length === 0) return;
                if (!isPreviewMode) {
                    currentIdx = currentMatches.length - 1;
                    setPreviewMode(true, false);
                } else {
                    currentIdx = (currentIdx - 1 + currentMatches.length) % currentMatches.length;
                    refreshPreviewHighlights(true);
                }
                refreshReplaceUI();
            });

            // 下一個（右空心三角，循環）
            $repNext.on('click', (e) => {
                e.stopPropagation();
                if (currentMatches.length === 0) return;
                if (!isPreviewMode) {
                    currentIdx = 0;
                    setPreviewMode(true, false);
                } else {
                    currentIdx = (currentIdx + 1) % currentMatches.length;
                    refreshPreviewHighlights(true);
                }
                refreshReplaceUI();
            });

            // 全部替換（代碼塊內不自動標紅；支援記憶進入前已選項目，再點一次反悔退出）
            $repAll.on('click', (e) => {
                e.stopPropagation();
                if (currentMatches.length === 0) return;

                if (!isAllReplaceActive) {
                    const nonCodeIndices = [];
                    for (let i = 0; i < currentMatches.length; i++) {
                        if (!currentMatches[i].isCode) nonCodeIndices.push(i);
                    }
                    if (nonCodeIndices.length === 0) return;

                    preAllReplaceSnapshot = new Set(selectedSet);
                    nonCodeIndices.forEach(i => selectedSet.add(i));
                    isAllReplaceActive = true;
                    if (!isPreviewMode) setPreviewMode(true, true);
                } else {
                    selectedSet = preAllReplaceSnapshot ? new Set(preAllReplaceSnapshot) : new Set();
                    preAllReplaceSnapshot = null;
                    isAllReplaceActive = false;
                }
                refreshPreviewHighlights(false);
                refreshReplaceUI();
            });
// 📱 手機端防點歪磁吸：點在高亮周圍 14px 內也能自動命中最近的高亮
            $fullPreview.on('click', function(e) {
                if ($(e.target).closest('.tank-rep-hit, summary').length) return;
                const hits = this.querySelectorAll('.tank-rep-hit');
                if (!hits.length) return;
                const x = e.clientX, y = e.clientY;
                let nearestEl = null;
                let minDist = 14; // 磁吸半徑，覺得還想更寬鬆可改成 18
                for (const el of hits) {
                    for (const rect of el.getClientRects()) {
                        if (rect.width === 0 && rect.height === 0) continue;
                        const dx = x < rect.left ? rect.left - x : (x > rect.right ? x - rect.right : 0);
                        const dy = y < rect.top ? rect.top - y : (y > rect.bottom ? y - rect.bottom : 0);
                        const dist = Math.hypot(dx, dy);
                        if (dist < minDist) {
                            minDist = dist;
                            nearestEl = el;
                        }
                    }
                }
                if (nearestEl) {
                    e.preventDefault();
                    e.stopPropagation();
                    $(nearestEl).trigger('click');
                }
            });
            
            // 防止誤點預覽框裡的超鏈接跳轉頁面
            $fullPreview.on('click', 'a', (e) => { e.preventDefault(); });

            // 預覽框裡單點高亮：白/黃 ↔ 紅（已替換預覽）
            $fullPreview.on('click', '.tank-rep-hit', function(e) {
                e.preventDefault();
                e.stopPropagation();
                const idx = Number(this.dataset.idx);
                if (Number.isNaN(idx) || idx < 0 || idx >= currentMatches.length) return;

                const wasSelected = selectedSet.has(idx);
                currentIdx = idx;

                if (wasSelected) {
                    selectedSet.delete(idx);
                    if (isAllReplaceActive && !currentMatches[idx].isCode) {
                        isAllReplaceActive = false;
                        preAllReplaceSnapshot = null;
                    }
                } else {
                    selectedSet.add(idx);
                }
                refreshPreviewHighlights(false);
                refreshReplaceUI();
            });

            // 若在劃詞框改了字，自動校準既有標紅座標，確保兩邊改動不打架
            $editor.on('input', () => {
                const { fullText } = buildDraftFullText();
                const oldFull = lastDraftFull;
                lastDraftFull = fullText;

                if (!$repFind.val()) return;

                // 新旧全文比对：前后相同的部分不动，只认出中间真正改了的那一段
                const minLen = Math.min(oldFull.length, fullText.length);
                let pre = 0;
                while (pre < minLen && oldFull[pre] === fullText[pre]) pre++;
                let suf = 0;
                while (suf < minLen - pre && oldFull[oldFull.length - 1 - suf] === fullText[fullText.length - 1 - suf]) suf++;
                const oldChangeEnd = oldFull.length - suf;
                const delta = fullText.length - oldFull.length;

                const mapKeySet = (idxSet) => {
                    const keys = new Set();
                    idxSet.forEach(i => {
                        const m = currentMatches[i];
                        if (!m) return;
                        if (m.rawEnd <= pre) keys.add(`${m.rawStart}:${m.rawEnd}`);                                   // 在改动前面：不动
                        else if (m.rawStart >= oldChangeEnd) keys.add(`${m.rawStart + delta}:${m.rawEnd + delta}`);   // 在改动后面：整体平移
                        // 改到这一处本身：这处已经不是原来的字，放弃标红
                    });
                    return keys;
                };
                const oldSelKeys = mapKeySet(selectedSet);
                const oldSnapKeys = preAllReplaceSnapshot ? mapKeySet(preAllReplaceSnapshot) : null;

                const res = buildRenderedReplacePreview(fullText, $repFind.val(), isCaseSensitive);
                currentMatches = res.matches;

                const newSel = new Set();
                const newSnap = oldSnapKeys ? new Set() : null;
                currentMatches.forEach((m, i) => {
                    const key = `${m.rawStart}:${m.rawEnd}`;
                    if (oldSelKeys.has(key)) newSel.add(i);
                    if (newSnap && oldSnapKeys.has(key)) newSnap.add(i);
                });
                selectedSet = newSel;
                preAllReplaceSnapshot = newSnap;
                // 「全部替换」开着时又新打出了原词：新词没被选中，按钮就不该再亮着，退回普通状态（已选的保留）
                if (isAllReplaceActive && currentMatches.some((m, i) => !m.isCode && !selectedSet.has(i))) {
                    isAllReplaceActive = false;
                    preAllReplaceSnapshot = null;
                }
                if (currentIdx >= currentMatches.length) currentIdx = currentMatches.length > 0 ? 0 : -1;

                $fullPreview.html(res.html);
                refreshPreviewHighlights(false);
                refreshReplaceUI();
            });
        }

        // 🧹 只清空编辑框，不保存；要生效必须用户自己点确认
        $mask.find('#tank-clear-btn').on('click', (e) => {
            e.stopPropagation();
            if (isPreviewMode) setPreviewMode(false);
            $editor.val('').trigger('input').focus();
        });

        $mask.find('#tank-cancel-btn').on('click', () => $mask.remove());

        if (!isError) {
            $saveBtn.on('click', async () => {
                const { fullText: draftFull, missingTokens, editorChanged } = buildDraftFullText();
                const selectedIndices = Array.from(selectedSet).sort((a, b) => b - a);

                if (!editorChanged && selectedIndices.length === 0) {
                    $mask.remove();
                    return;
                }

                // ⏳ 弹窗开着期间这层开始了流式生成：先不保存，弹窗留着，改的内容不会丢
                if (isMesGenerating(mesid)) {
                    window.parent.alert('⏳ 这层正在生成中，等生成完再点确认，免得被新内容覆盖。');
                    return;
                }

                // 🚨 触发破坏性警告！
                if (missingTokens > 0) {
                    const proceed = window.parent.confirm(`⚠️ 警告：检测到您删除了 ${missingTokens} 个 [🔗隐形网址] / [🖼️隐形图片] 占位符！\n\n如果点击【确定】，这些链接/图片将被永久销毁（用户自己行为，自己买单）。\n\n如果您手滑删错了，请点击【取消】默默擦屁股，返回弹窗。`);
                    if (!proceed) return;
                }

                const targetMsg = getMessageObj(mesid);
                if (!targetMsg) { window.parent.alert('❌ 系统底层找不到该消息！'); $mask.remove(); return; }

                const currentRaw = targetMsg.mes;
                const repVal = $repWith.val();
                let updatedFullText;

                if (currentRaw === rawText) {
                    updatedFullText = draftFull;
                    // 從後往前替換，座標絕不偏移
                    for (const idx of selectedIndices) {
                        const m = currentMatches[idx];
                        if (!m) continue;
                        updatedFullText = updatedFullText.substring(0, m.rawStart) + repVal + updatedFullText.substring(m.rawEnd);
                    }
                } else {
                    if (selectedIndices.length > 0) {
                        window.parent.alert('⚠️ 消息在弹窗打开期间被外部改动过，为防全文替换错位，已取消保存。');
                        $mask.remove();
                        return;
                    }
                    const proceed = window.parent.confirm('⚠️ 消息在弹窗打开期间被改动过，点【确定】智能保存。');
                    if (!proceed) { $mask.remove(); return; }
                    const isOriginalIntact = currentRaw.substring(extractObj.start, extractObj.end) === extractObj.rawChunk;
                    if (isOriginalIntact) {
                        const detokenizedText = detokenize($editor.val(), extractObj.tokens);
                        updatedFullText = currentRaw.substring(0, extractObj.start) + detokenizedText + currentRaw.substring(extractObj.end);
                    } else {
                        window.parent.alert('❌ 底层结构剧变，强制取消！'); $mask.remove(); return;
                    }
                }

                // 💾 🌟 历史快照大招：chat_id+mesid 双绑，最多 3 版本，新版插队最前
                pushHistory(targetMsg, currentRaw);

                $mask.remove();

                await applyMessageUpdate(mesid, updatedFullText, scrollBefore);
            });
        }
    }

    // ==================== 样式注入 ====================
    if (!$parentDoc.find('#st-tank-editor-css').length) {
        $parentDoc.find('head').append(`
            <style id="st-tank-editor-css">
                /* 核心基础样式：自适应高度 */
                #st-tank-editor {
                    min-height: 50px !important;
                    max-height: 155px !important; /* 限制最大高度为屏幕的40%，防止太长撑爆屏幕 */
                    field-sizing: content !important; 
                    
                    /* Firefox/IE/Edge 隐藏滚动条 */
                    scrollbar-width: none !important;
                    -ms-overflow-style: none !important;
                }
                
                /* Chrome/Safari 隐藏滚动条 */
                #st-tank-editor::-webkit-scrollbar {
                    display: none !important;
                    width: 0 !important;
                    height: 0 !important;
                }
                /* 🔁 詞彙替換欄與全文預覽樣式 */
                #tank-replace-btn.is-active {
                    background: color-mix(in srgb, var(--SmartThemeEmColor) 18%, transparent) !important;
                }
                .tank-rep-bar {
                    display: none;
                    flex-direction: column;
                    gap: 8px;
                    padding: 9px 10px;
                    background: color-mix(in srgb, var(--SmartThemeBodyColor) 5%, transparent);
                    border: 1px solid var(--SmartThemeBorderColor);
                    border-radius: 10px;
                }
                .tank-rep-bar.is-open { display: flex; }
                .tank-rep-row {
                    display: flex;
                    align-items: center;
                    gap: 6px;
                }
                .tank-rep-case {
                 flex: 0 0 auto;
                 width: 32px;
                 height: 32px;
                 box-sizing: border-box;
                 margin: 0;
                 padding: 0;
                 display: inline-flex;
                 align-items: center;
                 justify-content: center;
                 background: transparent;
                 border: 1px solid var(--SmartThemeBorderColor);
                 border-radius: 7px;
                 color: color-mix(in srgb, var(--SmartThemeBodyColor) 50%, transparent);
                 font-size: 12.5px;
                 font-weight: 600;
                 cursor: pointer;
                 font-family: inherit;
                 transition: color 0.15s;
             }
             .tank-rep-case.is-active {
                 color: #22c55e;
             }
             .tank-rep-input {
                 flex: 1;
                 min-width: 0;
                 height: 32px;
                 box-sizing: border-box;
                 margin: 0;
                 background: var(--SmartThemeBlurTintColor);
                 color: var(--SmartThemeBodyColor);
                 border: 1px solid var(--SmartThemeBorderColor);
                 border-radius: 7px;
                 padding: 0 8px;
                 font-size: 13px;
                 outline: none;
                 font-family: inherit;
             }
                .tank-rep-input:focus { border-color: var(--SmartThemeEmColor); }
                .tank-rep-label {
                    flex: 0 0 auto;
                    font-size: 12px;
                    color: var(--SmartThemeBodyColor);
                    opacity: 0.7;
                    white-space: nowrap;
                }
                .tank-rep-controls {
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    gap: 8px;
                }
                .tank-rep-fraction {
                    background: transparent;
                    border: 1px solid var(--SmartThemeBorderColor);
                    color: var(--SmartThemeBodyColor);
                    border-radius: 7px;
                    padding: 3px 10px;
                    font-size: 12.5px;
                    font-weight: 600;
                    cursor: pointer;
                    font-family: inherit;
                    transition: all 0.2s;
                }
                .tank-rep-fraction.is-preview {
                    border-color: var(--SmartThemeEmColor);
                    color: var(--SmartThemeEmColor);
                    background: color-mix(in srgb, var(--SmartThemeEmColor) 14%, transparent);
                }
                .tank-rep-nav {
                    display: inline-flex;
                    align-items: center;
                    gap: 6px;
                }
                .tank-rep-tri {
                    width: 30px;
                    height: 26px;
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                    background: transparent;
                    border: 1px solid var(--SmartThemeBorderColor);
                    border-radius: 7px;
                    color: var(--SmartThemeBodyColor);
                    cursor: pointer;
                    padding: 0;
                    opacity: 0.85;
                    transition: all 0.15s;
                }
                .tank-rep-tri:hover { opacity: 1; border-color: var(--SmartThemeEmColor); color: var(--SmartThemeEmColor); }
                .tank-rep-all {
                    background: transparent;
                    border: 1.5px solid rgba(156, 163, 175, 0.55);
                    color: var(--SmartThemeBodyColor);
                    border-radius: 7px;
                    padding: 3px 10px;
                    font-size: 12.5px;
                    font-weight: 600;
                    cursor: pointer;
                    font-family: inherit;
                    transition: all 0.2s;
                }
                .tank-rep-all.is-active {
                    border-color: #ef4444;
                    color: #ef4444;
                    background: rgba(239, 68, 68, 0.12);
                }

/* 全文預覽框（渲染版＋Safari 搜索白／黃高亮＋點擊變紅替換預覽） */
                .tank-full-preview {
                    width: 100%;
                    min-height: 80px;
                    max-height: 240px;
                    overflow-y: auto;
                    background: var(--SmartThemeBlurTintColor);
                    color: var(--SmartThemeBodyColor);
                    border: 1px solid var(--SmartThemeBorderColor);
                    border-radius: 8px;
                    padding: 12px;
                    font-size: 14px;
                    line-height: 1.7;
                    white-space: normal;
                    word-break: break-word;
                    user-select: none;
                }
                .tank-full-preview.mes_text {
                 padding: 12px !important;
                 margin: 0 !important;
                 max-width: none !important;
                 width: 100% !important;
                 overflow-y: auto !important;
                 font-size: 15.5px !important;
                 line-height: 1.9 !important;
                 touch-action: manipulation;
                }
                .tank-full-preview > :first-child { margin-top: 0; }
                .tank-full-preview > :last-child { margin-bottom: 0; }
                .tank-full-preview q::before, .tank-full-preview q::after { content: ""; }
                .tank-rep-hit {
                 background: #ffffff !important;
                 color: #111827 !important;
                 border-radius: 4px;
                 padding: 3px 5px;
                 cursor: pointer;
                 touch-action: manipulation;
                 transition: background-color 0.12s ease;
             }
                .tank-rep-hit.is-current {
                    background: #facc15 !important;
                    color: #111827 !important;
                    font-weight: 600;
                }
                .tank-rep-hit.is-selected {
                    background: #ef4444 !important;
                    color: #ffffff !important;
                    font-weight: 600;
                }
                .tank-rep-hit.is-selected.is-del {
                    text-decoration: line-through;
                    text-decoration-thickness: 1.8px;
                }
                .tank-rep-hit.is-code {
                    outline: 1px dashed rgba(148, 163, 184, 0.75);
                }
            </style>
        `);
    }

});