import { Hono } from "hono";
import { cors } from "hono/cors";
import { Database } from "bun:sqlite";
import mammoth from "mammoth";
import fs from "fs";

const app = new Hono();
app.use(cors());

// 确保目录存在
if (!fs.existsSync("./uploads")) fs.mkdirSync("./uploads");

// 数据库（多科目设计）
const db = new Database("./exam.db");

// 初始化表：科目表 + 题目表
db.exec(`
  CREATE TABLE IF NOT EXISTS subjects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,    -- 科目名称（唯一约束）
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject_id INTEGER NOT NULL,  -- 科目ID
    sequence INTEGER NOT NULL,    -- 题目序号
    type TEXT NOT NULL,           -- single/multiple/judge
    content TEXT NOT NULL,
    options TEXT,
    answer TEXT NOT NULL,
    FOREIGN KEY (subject_id) REFERENCES subjects(id)
  );
`);

// 如果已存在questions表但没有sequence字段，则添加该字段
try {
  db.exec(
    `ALTER TABLE questions ADD COLUMN sequence INTEGER NOT NULL DEFAULT 0`,
  );
} catch (e) {
  // 字段已存在时会报错，忽略即可
}

// 如果已存在subjects表但没有name字段的唯一索引，则添加
try {
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_subjects_name ON subjects(name)`,
  );
} catch (e) {
  // 索引已存在时会报错，忽略即可
}

// 题目类型
interface Question {
  subject_id: number;
  sequence: number; // 题目序号
  type: "single" | "multiple" | "judge";
  content: string; // 题干
  options: string[]; // 选项（判断题为['正确','错误']）
  answer: string; // 单选/多选为大写字母串，判断题为“正确”或“错误”
}

// ==============================================
// 1. 科目列表接口
// ==============================================
app.get("/api/subjects", (c) => {
  const list = db.query("SELECT * FROM subjects").all();
  return c.json({ list });
});

// ==============================================
// 2. 按科目分页获取题目（含科目名称）
// ==============================================
app.get("/api/questions", (c) => {
  const subjectId = c.req.query("subject_id");
  const page = parseInt(c.req.query("page") || "1");
  const limit = parseInt(c.req.query("limit") || "10");
  const offset = (page - 1) * limit;

  if (!subjectId) return c.json({ error: "缺少科目ID" }, 400);

  const total = db
    .prepare("SELECT COUNT(*) as count FROM questions WHERE subject_id = ?")
    .get(subjectId) as unknown as { count: number };

  // 查询科目名称
  const subject = db
    .prepare("SELECT name FROM subjects WHERE id = ?")
    .get(subjectId) as unknown as { name?: string };
  const subjectName = subject?.name || "";

  // 查询题目列表
  const list = db
    .prepare("SELECT * FROM questions WHERE subject_id = ? LIMIT ? OFFSET ?")
    .all(subjectId, limit, offset);

  return c.json({
    data: {
      subject_name: subjectName,
      list,
      pagination: {
        page,
        limit,
        total: total.count,
        pages: Math.ceil(total.count / limit),
      },
    },
  });
});

// ==============================================
// 3. 上传 Word 并导入到指定科目===> 修改为上传即为新增
// ==============================================
app.post("/api/upload", async (c) => {
  const { name, file } = await c.req.parseBody<{
    name?: string;
    file?: File;
  }>();

  if (!file || !name) return c.json({ error: "参数错误" }, 400);

  // 新增考试条目
  const insertExpense = db.prepare(`INSERT INTO subjects (name) VALUES (?)`);
  insertExpense.run(name);

  // 获取条目id
  const query = db.prepare("SELECT id FROM subjects WHERE name = ?");
  const result = query.get(name!) as unknown as { id: number };
  if (!result) return c.json({ error: "创建科目失败" }, 500);
  const subject_id = result.id;

  // 读取 Word
  const buffer = await (file as File).arrayBuffer();
  const text = (await mammoth.extractRawText({ buffer: Buffer.from(buffer) }))
    .value;

  // 解析题目（通用模板）
  const questions = parseExamText(Number(subject_id), text);

  // 批量入库
  const insert = db.prepare(`
    INSERT INTO questions (subject_id, sequence, type, content, options, answer)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const batch = db.transaction((items: Question[]) => {
    for (let i = 0; i < items.length; i++) {
      const q = items[i];
      if (q) {
        insert.run(
          q.subject_id,
          i + 1, // 序号从1开始
          q.type,
          q.content,
          JSON.stringify(q.options),
          q.answer,
        );
      }
    }
  });

  await batch(questions);

  return c.json({
    message: "上传解析成功",
    count: questions.length,
  });
});

// ==============================================
// 4. 删除科目及关联题目
// ==============================================
app.delete("/api/subjects/:subject_id", (c) => {
  const subjectId = parseInt(c.req.param("subject_id"));

  if (isNaN(subjectId)) {
    return c.json({ error: "科目ID必须为数字" }, 400);
  }

  // 先删除关联的题目记录
  const deleteQuestions = db.prepare(
    "DELETE FROM questions WHERE subject_id = ?",
  );
  deleteQuestions.run(subjectId);

  // 再删除科目记录
  const deleteSubject = db.prepare("DELETE FROM subjects WHERE id = ?");
  const result = deleteSubject.run(subjectId);

  if (result.changes === 0) {
    return c.json({ error: "科目不存在" }, 404);
  }

  return c.json({ message: "删除成功" });
});

// ==============================================
// 5. 批量校验答案
// ==============================================
app.post("/api/check", async (c) => {
  const { answers } = await c.req.json<{ answers: Record<number, string> }>();
  const results: Record<number, boolean> = {};

  for (const [id, userAns] of Object.entries(answers)) {
    const q = db
      .prepare("SELECT answer FROM questions WHERE id = ?")
      .get(id) as unknown as { answer: string };
    results[Number(id)] = userAns === q?.answer;
  }

  return c.json({ results });
});

// ==============================================
// 解析 Word 内容（通用考试模板）
// ==============================================

function parseExamText(subject_id: number, text: string): Question[] {
  const questions: Question[] = [];
  if (!text) return questions;

  // 1. 先提取所有答案及其位置（支持有无冒号，支持多选题多个答案，支持"笞"错别字）
  const answerPattern = /正确答[案笞][：:]?\s*([A-Z]+)/gi;
  const answers: { index: number; answer: string; used: boolean }[] = [];
  let match;

  while ((match = answerPattern.exec(text)) !== null) {
    const answerStr = match[1];
    if (!answerStr) continue;
    answers.push({
      index: match.index,
      answer: answerStr.toUpperCase(),
      used: false, // 标记是否已被使用
    });
  }

  if (answers.length === 0) return questions;

  // 2. 提取所有题号及其位置（支持字母l/1、O/0混淆的情况，支持多种题号格式）
  // 使用更宽松的正则，支持更多前置字符和格式
  const numPattern = /(?:^|\s|\r|\n|\t|>|\u3000)([\dOl]+)[.．、]/g;
  const questionNumbers: { index: number; num: number; endIndex: number }[] =
    [];

  while ((match = numPattern.exec(text)) !== null) {
    const matchedNumStr = match[1];
    if (!matchedNumStr) continue;

    // 将字母l替换为1，字母O替换为0（处理Word字体渲染问题）
    const numStr = matchedNumStr.replace(/l/g, "1").replace(/O/g, "0");
    const num = parseInt(numStr, 10);
    if (isNaN(num)) continue; // 跳过无效的题号

    // 排除选项中的数字（如 "A. 1.8m" 中的 "1."）
    // 检查前面是否有选项格式（如 "A. " 或 "B. "），要求严格匹配：字母+点+空格
    const prevText = text.substring(Math.max(0, match.index - 3), match.index);
    if (/[A-Z]\.\s$/.test(prevText) || /[A-Z]．\s$/.test(prevText)) {
      continue; // 跳过选项中的数字
    }

    questionNumbers.push({
      index: match.index + match[0].indexOf(matchedNumStr), // 数字开始位置
      num,
      endIndex: match.index + match[0].length, // 题号结束位置（包括分隔符）
    });
  }

  if (questionNumbers.length === 0) return questions;

  // 3. 遍历每个题号，在该题范围内查找对应的答案
  for (let i = 0; i < questionNumbers.length; i++) {
    const qNum = questionNumbers[i]!;

    // 确定当前题目的结束位置（到下一题号开始位置）
    const nextQStart =
      i < questionNumbers.length - 1
        ? questionNumbers[i + 1]!.index
        : text.length;

    // 在当前题目范围内查找**未使用**的答案
    let ans: { index: number; answer: string; used: boolean } | null = null;
    for (let j = 0; j < answers.length; j++) {
      const answer = answers[j]!;
      // 检查答案是否在当前题目范围内且未被使用
      if (
        !answer.used &&
        answer.index >= qNum.endIndex &&
        answer.index < nextQStart
      ) {
        ans = answer;
        answer.used = true;
        break;
      }
    }

    if (!ans) continue;

    const qEnd = ans.index;

    // 提取题目内容（从题号结束位置到题目结束位置）
    const qContent = text.substring(qNum.endIndex, qEnd).trim();
    if (!qContent) continue;

    // 将挤在一行的多个选项拆成独立行
    let processedItem = qContent.replace(
      /([^\n])\s+(?=[A-Z](?:[.．、]|正确|错误))/g,
      "$1\n",
    );

    // 提取题干（直到第一个选项开始）
    const contentReg = /^([\s\S]*?)(?=\s*[A-Z](?:[.．、]|正确|错误)|$)/;
    const contentMatch = processedItem.match(contentReg);
    const content =
      contentMatch && contentMatch[1] ? contentMatch[1].trim() : "";
    if (!content) continue;

    // 提取选项（保留字母标识）
    const rawOptions =
      processedItem.match(/[A-Z](?:[.．、]|正确|错误)[^\n]*/g) || [];
    const options: string[] = rawOptions.map((o) => o.trim());

    if (options.length === 0) continue;

    // 判断题型并生成题目对象
    const isJudge =
      options.length === 2 &&
      options.every((opt) => opt && /正确|错误/.test(opt));

    if (isJudge) {
      // 判断题：选项固定为['正确','错误']，答案A→正确，B→错误
      questions.push({
        subject_id,
        sequence: qNum.num,
        type: "judge" as const,
        content,
        options: ["正确", "错误"],
        answer: ans.answer === "A" ? "正确" : "错误",
      });
    } else if (ans.answer.length > 1) {
      // 多选题
      questions.push({
        subject_id,
        sequence: qNum.num,
        type: "multiple" as const,
        content,
        options,
        answer: ans.answer,
      });
    } else {
      // 单选题
      questions.push({
        subject_id,
        sequence: qNum.num,
        type: "single" as const,
        content,
        options,
        answer: ans.answer,
      });
    }
  }

  return questions;
}
app.get("/ping", async (c) => {
  return c.json({ hello: "this is a test" });
});
// 启动
const port = process.env.PORT || 3131;
console.log(`✅ Bun 后端运行：http://localhost:${port}`);
export default { port, fetch: app.fetch };
