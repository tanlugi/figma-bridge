# Figma Bridge

Um servidor MCP e um plugin do Figma que deixam agentes de IA (Claude Code, Codex ou qualquer cliente MCP) lerem e editarem o arquivo que está aberto **no seu próprio Figma**, pela API de plugins.

O servidor MCP hospedado pelo Figma conta as leituras que uma conta faz por dia e por minuto (veja [os limites dele](https://developers.figma.com/docs/figma-mcp-server/rate-limits-access/)). Vários agentes no mesmo arquivo chegam nesse limite rápido. O Figma Bridge vai por outro caminho: um plugin rodando dentro do seu Figma, no seu computador, falando com um servidor local. Não há contagem de chamadas.

English: [README.md](README.md)

> Não oficial. Sem vínculo com o Figma nem endosso dele. Só age nos arquivos que você tem abertos, como você, com o que qualquer plugin do Figma pode fazer.

## Como funciona

- **`plugin/`** é o plugin do Figma. É a única parte que toca o documento.
- **`server/bridge.mjs`** é o servidor MCP que os agentes iniciam. Fala com o plugin só dentro deste computador (`127.0.0.1`, porta 47821). Sem dependências: só precisa do Node 20 ou mais novo.

```
agente --MCP--> bridge.mjs --127.0.0.1--> (o primeiro bridge aberto) <--busca comandos-- plugin no Figma
```

Cada agente inicia o seu `bridge.mjs`. O primeiro fica com a porta e é com ele que o plugin fala; os outros mandam as chamadas por ele, e um deles assume quando ele fecha. Os comandos entram numa fila e rodam um de cada vez.

## Instalar (uma vez)

1. **Importar o plugin.** No app de desktop do Figma, abra qualquer arquivo e vá em `Plugins › Development › Import plugin from manifest…`. Escolha `plugin/manifest.json` desta pasta.
2. **Abrir o plugin.** `Plugins › Development › Figma Bridge`. Uma janelinha diz que falta a chave.
3. **Copiar a chave.** Num terminal, nesta pasta:

   ```
   node server/bridge.mjs --pair
   ```

   A chave vai para a área de transferência (não aparece na tela). Cole na janelinha e salve. O Figma guarda a chave neste computador; só é preciso fazer isso uma vez. Em sistemas sem comando de área de transferência, a resposta diz em qual arquivo a chave está.
4. **Ligar aos agentes.** Veja abaixo.

## Ligar aos agentes

O servidor é sempre o mesmo comando: `node` com o caminho de `server/bridge.mjs`.

**Qualquer cliente MCP que lê `.mcp.json`** (o Claude Code num projeto, por exemplo):

```json
{
  "mcpServers": {
    "figma-bridge": {
      "command": "node",
      "args": ["/caminho/para/figma-bridge/server/bridge.mjs"]
    }
  }
}
```

**Claude Code, para todos os projetos:**

```
claude mcp add figma-bridge --scope user -- node "/caminho/para/figma-bridge/server/bridge.mjs"
```

**Codex**, em `~/.codex/config.toml`:

```toml
[mcp_servers.figma-bridge]
command = "node"
args = ["/caminho/para/figma-bridge/server/bridge.mjs"]
```

## No dia a dia

- Abra o arquivo no Figma e rode `Plugins › Development › Figma Bridge`. **A janelinha precisa ficar aberta** enquanto os agentes trabalham.
- O Figma pode ficar em segundo plano, encoberto ou minimizado: um comando longo termina e a resposta chega ao agente. Fechar a janelinha (ou recarregar o plugin) é percebido na hora, e o comando que estava rodando termina com "The plugin was closed."
- A bolinha fica verde quando algum agente com o Figma Bridge está aberto. Sem nenhum, ela diz que está procurando o servidor e conecta sozinha depois.
- Para conferir pelo terminal: `node server/bridge.mjs --status`.
- O que os agentes mudam aparece na hora no arquivo e é seu para desfazer com Ctrl+Z, um passo por comando.

## Ferramentas

| Ferramenta | O que faz |
| --- | --- |
| `figma_status` | Diz se o plugin está rodando, em qual arquivo, as páginas e a seleção. |
| `figma_tree` | As camadas de um nó em lista: id, tipo, nome, posição, tamanho, auto layout, recorte, texto, cor. |
| `figma_find` | Acha nós pelo nome e pelo tipo, na página atual, em uma página ou em todas. |
| `figma_screenshot` | Imagens de até 12 nós numa chamada só. Com `saveTo`, também grava os arquivos (PNG, JPG ou SVG), com o nome do nó e o id. |
| `figma_audit` | Mede um quadro e lista os problemas de layout, com ids e pixels (veja abaixo). |
| `figma_run` | Roda JavaScript com a API de plugins do Figma: lê e edita qualquer coisa. `shot(node)` devolve imagem, `log()` devolve linhas. |
| `figma_place_image` | Traz uma imagem do computador (PNG, JPG ou GIF) para o arquivo: como camada nova ou como preenchimento de um nó que já existe. |
| `figma_show` | Seleciona os nós e leva a sua janela do Figma até eles. |

### O que o `figma_audit` aponta

- Textos desenhados um em cima do outro (uma cópia do mesmo texto logo atrás, usada como contorno, não conta).
- Controles do mesmo grupo que se sobrepõem sem um estar dentro do outro, como abas em cima do cabeçalho.
- Conteúdo cortado por um quadro com recorte, escondido por ele, ou para fora do quadro auditado.
- Texto maior que a própria caixa, e texto curto que quebrou em mais de uma linha (um preço, o texto de um botão).
- Texto de marcação no lugar de ícone ("icon", "eye", "gift"…) e caixa tracejada sem arte dentro.
- Texto menor que 10 px (ajustável com `minFont`).

Não contam como problema, porque é assim que essas telas são desenhadas: contornos de dois textos que se encostam por 1 ou 2 px, linhas roladas para fora de uma lista, a moldura da janela por baixo do cabeçalho e do botão de fechar, e listas feitas para rolar.

Ele não julga estilo, espaçamento nem cores, e não vê um espaço vazio sem nada marcando: olhar a imagem continua fazendo parte do trabalho.

## Limites

- Precisa do Figma aberto neste computador, no arquivo certo, com a janelinha do plugin aberta. Sem isso, os agentes recebem um aviso para pedir a você que abra.
- Só um plugin roda por arquivo: abrir outro plugin fecha o Figma Bridge.
- Com o plugin aberto em mais de um arquivo, o agente escolhe pelo nome (argumento `file`); sem nome, vale o que abriu por último.
- Um comando de cada vez por arquivo. Vários agentes podem usar ao mesmo tempo; as chamadas esperam na fila.
- A página atual e a seleção são suas e uma só para todos os agentes: eles devem indicar nós e páginas pelo id.
- Não faz o que só o MCP hospedado do Figma faz: buscar em bibliotecas da equipe, Code Connect, comentários, FigJam e Slides.

## Segurança

- O servidor só escuta neste computador (`127.0.0.1` e `::1`), nunca na rede.
- Tudo exige a chave, que fica em `%LOCALAPPDATA%\FigmaBridge\key` no Windows ou em `~/.figma-bridge/key` nos outros sistemas, e é criada na primeira vez. Sem ela, uma página aberta no navegador não consegue mandar comandos para o seu Figma.
- O servidor nunca entrega a chave a um agente, e ela não é gravada em projeto nem em log. Ela barra outros programas e páginas da web, não o agente que você conectou: um script que o agente roda no plugin consegue ler o armazenamento do próprio plugin, onde o Figma guarda a chave, como qualquer código de plugin. Para trocar: apague o arquivo, rode `--pair` de novo e use "Trocar a chave" na janelinha.
- `figma_run` executa o código que o agente escrever, com o mesmo alcance de um plugin: o arquivo aberto. Não tem acesso a disco, e o manifesto do plugin não libera nenhuma rede além do servidor local.
- O servidor só grava imagens (`saveTo`) dentro da pasta em que o agente trabalha. Para liberar outras pastas, liste-as em `FIGMA_BRIDGE_WRITE_DIRS` para quem inicia o servidor (separadas por `;` no Windows e `:` nos outros). Do disco ele só lê arquivos de imagem, e só os que o agente indicar em `figma_place_image`.

## Trocar a porta

A porta 47821 aparece em três lugares, que precisam ser iguais: a variável `FIGMA_BRIDGE_PORT` de quem inicia o servidor, `devAllowedDomains` em `plugin/manifest.json` e `BASE` em `plugin/ui.html`.

## Testes

```
node --test
```

Cobrem o servidor (MCP, chave, fila, dois agentes dividindo a porta, vários arquivos, tempo esgotado, gravar e ler imagens) e os comandos do plugin com um documento de mentira (a conferência de layout, a árvore, a busca, o script, colocar imagens).

## Licença

[MIT](LICENSE)
