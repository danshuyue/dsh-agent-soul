// ---- 记忆（markdown 文件视图）-------------------------------------------
    // 片段：运行在 client.js 工厂函数作用域内。
    // 可用：h / Card / apiGet / apiPost / useState / useEffect / useCallback / cwdWithFallback。
    //
    // 2026-12-25：记忆改成当前工作区 memory-md/ 下的 markdown 文件。
    // 这里只做「看文件、改原文、存原文、删主题、整理索引」以及注入开关，
    // 不再展示旧卡片的清晰度、重要度、pin 和衰减参数。

    function MemoryTab(props) {
      var config = props.config || {}
      var state = props.state || {}
      var [selectedCwd, setSelectedCwd] = useState('')
      var [files, setFiles] = useState([])
      var [selectedFile, setSelectedFile] = useState('')
      var [draftName, setDraftName] = useState('')
      var [draftText, setDraftText] = useState('')
      var [status, setStatus] = useState('')
      var [busy, setBusy] = useState(false)
      var [stats, setStats] = useState(null)
      var cwd = selectedCwd !== '' ? selectedCwd : cwdWithFallback(props)
      var workspaces = Array.isArray(state.workspaces) ? state.workspaces : []

      function patchConfig(next) {
        var changed = {}
        Object.keys(next).forEach(function (k) {
          if (next[k] !== config[k]) changed[k] = next[k]
        })
        if (Object.keys(changed).length === 0) return
        apiPost('/config', { config: changed })
          .then(function () { setStatus('配置已保存'); if (typeof props.reload === 'function') props.reload() })
          .catch(function (e) { setStatus('保存失败：' + e.message) })
      }

      var loadList = useCallback(function (keepFile) {
        var url = '/memory' + (cwd ? '?cwd=' + encodeURIComponent(cwd) : '')
        return apiGet(url)
          .then(function (data) {
            var list = data.files || []
            setFiles(list)
            setStats(data.stats || null)
            setStatus('')
            var want = keepFile && list.some(function (f) { return f.name === keepFile })
              ? keepFile
              : (data.file || '')
            if (want !== '') {
              setSelectedFile(want)
              return apiGet('/memory?file=' + encodeURIComponent(want) + (cwd ? '&cwd=' + encodeURIComponent(cwd) : ''))
                .then(function (full) {
                  setSelectedFile(full.file || want)
                  setDraftName(full.file || want)
                  setDraftText(full.text || '')
                })
            }
            setSelectedFile('')
            setDraftName('')
            setDraftText('')
            return null
          })
          .catch(function (e) { setStatus('读取失败：' + e.message); setFiles([]) })
      }, [cwd])

      useEffect(function () { loadList('') }, [loadList])

      function openFile(name) {
        apiGet('/memory?file=' + encodeURIComponent(name) + (cwd ? '&cwd=' + encodeURIComponent(cwd) : ''))
          .then(function (data) {
            setSelectedFile(data.file || name)
            setDraftName(data.file || name)
            setDraftText(data.text || '')
            setStatus('')
          })
          .catch(function (e) { setStatus('打开失败：' + e.message) })
      }

      function saveFile() {
        var name = draftName.trim()
        if (name === '') { setStatus('文件名/主题名不能为空'); return }
        if (draftText.trim() === '') { setStatus('正文不能为空（想删文件请点删除）'); return }
        setBusy(true)
        // 改了文件名：先按新名写入，再把旧文件删掉（_index.md 不允许改名删除）
        var renamed = selectedFile !== '' && selectedFile !== name && selectedFile !== '_index.md'
        var chain = apiPost('/memory', { cwd: cwd, action: 'save', name: name, content: draftText })
        if (renamed) {
          chain = chain.then(function () {
            return apiPost('/memory', { cwd: cwd, action: 'delete', file: selectedFile })
          })
        }
        chain.then(function () {
          setSelectedFile(name)
          setStatus('已保存到 ' + name)
          loadList(name)
          if (typeof props.reload === 'function') props.reload()
        }).catch(function (e) {
          setStatus('保存失败：' + e.message)
        }).then(function () { setBusy(false) })
      }

      function removeFile() {
        if (selectedFile === '' || selectedFile === '_index.md') return
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm('删除主题文件「' + selectedFile + '」？（删除前会自动写进本地 _archive 归档）')) return
        }
        apiPost('/memory', { cwd: cwd, action: 'delete', file: selectedFile })
          .then(function () {
            setSelectedFile('')
            setDraftName('')
            setDraftText('')
            setStatus('已删除（已先写入本地归档）')
            loadList('')
          })
          .catch(function (e) { setStatus('删除失败：' + e.message) })
      }

      function maintainNow() {
        setStatus('整理索引中…')
        apiPost('/maintain', { cwd: cwd })
          .then(function (data) {
            var r = data.report || {}
            setStatus('索引已整理：补了 ' + (r.added || 0) + ' 个指针，清了 ' + (r.removed || 0) + ' 个死指针' + (r.skipped ? '（跳过 ' + r.skipped + ' 项超限）' : ''))
            loadList(selectedFile)
            if (typeof props.reload === 'function') props.reload()
          })
          .catch(function (e) { setStatus('整理失败：' + e.message) })
      }

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h(Card, {
          title: '工作区记忆文件',
          meta: stats ? ('主题 ' + (stats.topics || 0) + ' 个 · 共 ' + (stats.entries || 0) + ' 条 · 索引 ' + (stats.indexLines || 0) + ' 行') : 'memory-md/'
        },
          h('p', { className: 'soul-note' },
            '记忆存在各工作区的 memory-md/ 文件夹里：_index.md 是总索引（她可以自己写索引说明和置顶区），其余按主题分 md 文件。不衰减、不自动删；觉得过时她会先归档再 forget。'
          ),
          h('div', { className: 'soul-row', style: { marginBottom: 8 } },
            h('span', { className: 'soul-meta' }, '工作区'),
            h('select', {
              className: 'soul-input',
              value: selectedCwd,
              onChange: function (e) { setSelectedCwd(e.target.value); setSelectedFile('') }
            },
              h('option', { value: '' }, '跟随当前会话（' + (cwd || '未确定') + '）'),
              workspaces.map(function (w) {
                return h('option', { key: w.key || w.cwd, value: w.cwd }, (w.title || w.cwd) + ' — ' + w.cwd)
              })
            )
          ),
          h('p', { className: 'soul-meta', style: { marginBottom: 8 } }, '目录：' + (cwd ? cwd + '\\memory-md' : '默认记忆目录')),
          h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap' } },
            h('div', { style: { flex: '0 1 260px', minWidth: 200 } },
              h('div', { className: 'soul-row', style: { marginBottom: 6 } },
                h('button', {
                  className: 'soul-btn',
                  onClick: function () {
                    setSelectedFile('')
                    setDraftName('新主题.md')
                    setDraftText('# 新主题\n\n- ')
                    setStatus('填好主题文件名和条目后点保存')
                  }
                }, '+ 新建主题'),
                h('button', { className: 'soul-btn', onClick: function () { loadList(selectedFile) } }, '刷新')
              ),
              files.length === 0
                ? h('div', { className: 'soul-empty' }, '还没有记忆文件。她写第一条 soul_memory 或点「新建主题」就会出现。')
                : h('div', { className: 'soul-list soul-list-fixed' }, files.map(function (f) {
                  return h('div', {
                    key: f.name,
                    className: 'soul-item',
                    style: { cursor: 'pointer', borderColor: selectedFile === f.name ? 'var(--soul-brand)' : undefined },
                    onClick: function () { openFile(f.name) }
                  },
                    h('div', { className: 'soul-item-text' },
                      h('div', { style: { fontWeight: selectedFile === f.name ? 600 : 400 } }, f.isIndex ? '_index.md（索引）' : f.name),
                      h('div', { className: 'soul-meta' }, f.chars + ' 字')
                    )
                  )
                }))
            ),
            h('div', { style: { flex: '1 1 360px', minWidth: 260 } },
              h('div', { className: 'soul-row', style: { marginBottom: 6 } },
                h('input', {
                  className: 'soul-input soul-grow',
                  value: draftName,
                  placeholder: '例如：口味偏好.md（索引为 _index.md）',
                  onChange: function (e) { setDraftName(e.target.value) }
                }),
                h('button', { className: 'soul-btn on', disabled: busy, onClick: saveFile }, busy ? '保存中…' : '保存'),
                h('button', {
                  className: 'soul-btn danger',
                  disabled: selectedFile === '' || selectedFile === '_index.md',
                  onClick: removeFile
                }, '删除')
              ),
              h('textarea', {
                className: 'soul-input',
                rows: 16,
                style: { width: '100%', fontFamily: 'monospace', fontSize: 12, boxSizing: 'border-box' },
                value: draftText,
                placeholder: '在这里直接编辑 markdown 原文。手改保存后下一轮注入立刻生效。',
                onChange: function (e) { setDraftText(e.target.value) }
              }),
              h('p', { className: 'soul-meta' }, '主题文件上限 30KB，_index.md 上限 150 行；带下划线前缀的内部文件（如归档）不在此编辑。')
            )
          )
        ),

        h(Card, { title: '记忆注入与索引整理' },
          h('div', { className: 'soul-row', style: { padding: '6px 0' } },
            h('div', { className: 'soul-grow' },
              h('div', null, '注入记忆'),
              h('p', { className: 'soul-note' }, '关掉后记忆不注入提示词；笔记、人格、日记不受影响')
            ),
            h('input', {
              type: 'checkbox',
              checked: config.memoryEnabled !== false,
              onChange: function (e) { patchConfig({ memoryEnabled: e.target.checked }) }
            })
          ),
          h('div', { className: 'soul-row' },
            h('span', { className: 'soul-grow' }, '记忆段注入预算（字）'),
            h('input', {
              className: 'soul-input',
              type: 'number',
              style: { maxWidth: 110 },
              value: config.injectMaxChars || 2000,
              onChange: function (e) { patchConfig({ injectMaxChars: Number(e.target.value) || 2000 }) }
            })
          ),
          h('div', { className: 'soul-row', style: { padding: '6px 0' } },
            h('div', { className: 'soul-grow' },
              h('div', null, '按当前这句话带出相关记忆'),
              h('p', { className: 'soul-note' }, '纯本地关键词匹配（不调模型、不打分持久化），最多带出 3 条相关原句')
            ),
            h('input', {
              type: 'checkbox',
              checked: config.memoryRecall !== false,
              onChange: function (e) { patchConfig({ memoryRecall: e.target.checked }) }
            })
          ),
          h('div', { className: 'soul-row', style: { marginTop: 8 } },
            h('button', { className: 'soul-btn', onClick: maintainNow }, '整理索引（补漏、清死指针）')
          ),
          status !== '' ? h('p', { className: 'soul-note', style: { marginTop: 8 } }, status) : null
        )
      )
    }
