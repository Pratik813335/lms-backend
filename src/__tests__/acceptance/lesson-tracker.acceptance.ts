import {Client, expect} from '@loopback/testlab';
import {LmsBackendApplication} from '../../application';
import {setupApplication} from './test-helper';

describe('Lesson tracker: start → study → homework → quiz → module/final assessments', () => {
  let app: LmsBackendApplication;
  let client: Client;
  let admin: string;
  let student: string;
  let courseId: string;
  let l1: string;
  let l2: string;
  let quizId: string;
  let modAssessId: string;
  let finalId: string;
  let q: Record<string, string> = {};

  const auth = (t: string) => ({Authorization: `Bearer ${t}`});
  const post = (url: string, t = student, body: object = {}) =>
    client.post(url).set(auth(t)).send(body);
  const syllabus = async () =>
    (await client.get(`/courses/${courseId}/syllabus`).set(auth(student)).expect(200)).body.data;
  const mkAssessment = async (body: object, correct: string) => {
    const res = await client
      .post(`/courses/${courseId}/assessments`)
      .set(auth(admin))
      .send({
        passingPercentage: 70,
        questions: [{type: 'mcq', text: '2+2?', options: ['3', '4'], correctAnswer: correct}],
        ...body,
      })
      .expect(200);
    return res.body.data;
  };
  const submit = async (assessment: any, answer: string) =>
    (await post(`/assessments/${assessment.id}/submit`, student, {
      answers: {[assessment.questions[0].id]: answer},
    }).expect(200)).body.data;

  before(async () => {
    process.env.LESSON_MIN_STUDY_SECONDS = '0';
    ({app, client} = await setupApplication());
    const roles = (await client.get('/auth/roles').expect(200)).body.roles;
    const t = Date.now();
    admin = (
      await client.post('/auth/signup').send({
        email: `lt_admin_${t}@example.com`,
        password: 'AdminPassword123!',
        roleId: roles.find((r: any) => r.key === 'admin').id,
        fullName: 'Tracker Admin',
      }).expect(200)
    ).body.token;
    const grade = (
      await client.post('/masters/grade-levels').set(auth(admin))
        .send({label: 'Grade 10', value: `g10_lt_${t}`, category: 'senior'}).expect(200)
    ).body.data.id;
    const subject = (
      await client.post('/masters/subjects').set(auth(admin))
        .send({label: `Tracker Subj ${t}`, value: `lt_subj_${t}`}).expect(200)
    ).body.data.id;
    courseId = (
      await client.post('/courses').set(auth(admin))
        .send({title: `Tracker Course ${t}`, subjectId: subject, gradeLevelId: grade, status: 'published'})
        .expect(200)
    ).body.data.id;
    const m1 = (await client.post(`/courses/${courseId}/modules`).set(auth(admin)).send({title: 'M1', orderIndex: 1}).expect(200)).body.data.id;
    const m2 = (await client.post(`/courses/${courseId}/modules`).set(auth(admin)).send({title: 'M2', orderIndex: 2}).expect(200)).body.data.id;
    l1 = (
      await client.post(`/modules/${m1}/lessons`).set(auth(admin))
        .send({title: 'L1', type: 'text', orderIndex: 1, content: {assignment: 'Write a short note on fractions.'}})
        .expect(200)
    ).body.data.id;
    l2 = (await client.post(`/modules/${m2}/lessons`).set(auth(admin)).send({title: 'L2', type: 'text', orderIndex: 1}).expect(200)).body.data.id;

    const quiz = await mkAssessment({title: 'L1 Quiz', type: 'quiz', lessonId: l1}, '4');
    quizId = quiz.id;
    q.quiz = quiz.questions[0].id;
    modAssessId = (await mkAssessment({title: 'M1 Test', type: 'module', moduleId: m1}, '4')).id;
    finalId = (await mkAssessment({title: 'Final', type: 'final'}, '4')).id;

    student = (
      await client.post('/auth/student/signup').send({
        email: `lt_student_${t}@example.com`,
        password: 'StudentPassword123!',
        fullName: 'Tracker Student',
        gradeLevelId: grade,
      }).expect(200)
    ).body.token;
    await post(`/courses/${courseId}/enroll`).expect(200);
  });

  after(async () => {
    await app.stop();
  });

  it('blocks complete and later lessons until stages are done', async () => {
    const r = await post(`/lessons/${l1}/complete`).expect(422);
    expect(r.body.error.code).to.equal('LESSON_REQUIREMENTS_NOT_MET');
    await post(`/lessons/${l2}/start`).expect(403); // locked
    await post(`/lessons/${l1}/study`).expect(409); // not started
    await post(`/lessons/${l1}/homework`, student, {answer: 'long enough homework answer'}).expect(409);
  });

  it('progress endpoint reports actionable for the unlocked lesson and not for a locked one', async () => {
    const first = (await client.get(`/lessons/${l1}/progress`).set(auth(student)).expect(200)).body.data;
    expect(first.actionable).to.be.true();
    const locked = (await client.get(`/lessons/${l2}/progress`).set(auth(student)).expect(200)).body.data;
    expect(locked.actionable).to.be.false();
  });

  it('walks L1: start → study → homework → quiz → complete', async () => {
    const started = (await post(`/lessons/${l1}/start`).expect(200)).body.data;
    expect(started.stage).to.equal('studying');
    expect(started.actionable).to.be.true();
    expect((await post(`/lessons/${l1}/study`).expect(200)).body.data.stage).to.equal('homework');
    await post(`/lessons/${l1}/homework`, student, {answer: 'short'}).expect(422);
    const hw = await post(`/lessons/${l1}/homework`, student, {answer: 'Fractions split a whole into equal parts.'}).expect(200);
    expect(hw.body.data.stage).to.equal('assessment');
    await post(`/lessons/${l1}/complete`).expect(422);

    expect((await submit({id: quizId, questions: [{id: q.quiz}]}, '3')).isPassed).to.be.false();
    await post(`/lessons/${l1}/complete`).expect(422); // failed quiz doesn't count
    expect((await submit({id: quizId, questions: [{id: q.quiz}]}, '4')).isPassed).to.be.true();

    const tracker = (await client.get(`/lessons/${l1}/progress`).set(auth(student)).expect(200)).body.data;
    expect(tracker.stage).to.equal('ready_to_complete');
    const done = (await post(`/lessons/${l1}/complete`).expect(200)).body.data;
    expect(done.xpAwarded).to.equal(50);
    expect(done.courseCompleted).to.be.false();
  });

  it('module assessment gates the next module', async () => {
    const s = await syllabus();
    expect(s.modules[0].lessons[0].status).to.equal('done');
    expect(s.modules[0].moduleComplete).to.be.false();
    expect(s.modules[1].lessons[0].status).to.equal('locked');
    await post(`/lessons/${l2}/start`).expect(403);

    await submit(await getAssessment(modAssessId), '4');
    const s2 = await syllabus();
    expect(s2.modules[0].moduleComplete).to.be.true();
    expect(s2.modules[1].lessons[0].status).to.equal('current');
  });

  it('final assessment gates course completion + certificate', async () => {
    await post(`/lessons/${l2}/start`).expect(200);
    await post(`/lessons/${l2}/study`).expect(200);
    const done = (await post(`/lessons/${l2}/complete`).expect(200)).body.data;
    expect(done.progressRate).to.equal(99);
    expect(done.courseCompleted).to.be.false();
    expect(done.pendingAssessments).to.have.length(1);

    const res = await submit(await getAssessment(finalId), '4');
    expect(res.courseProgress.courseCompleted).to.be.true();
    expect(res.courseProgress.progressRate).to.equal(100);
  });

  async function getAssessment(id: string) {
    return (await client.get(`/assessments/${id}`).set(auth(student)).expect(200)).body.data;
  }
});
