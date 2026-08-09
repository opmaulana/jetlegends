import { GraduationCap, Play, Square, X } from "lucide-react";
import { TRAINING_LESSONS, type TrainingLessonId } from "../game/TrainingDirector";
import { useGameStore } from "../game/store";

/**
 * Flight-school lesson picker. Starting a lesson drops straight into the
 * flight with the instructor banner active; the director takes it from there.
 */
export function TrainingMenu(): JSX.Element {
  const setPanel = useGameStore((state) => state.setPanel);
  const startTraining = useGameStore((state) => state.startTraining);
  const stopTraining = useGameStore((state) => state.stopTraining);
  const training = useGameStore((state) => state.training);

  const begin = (lesson: TrainingLessonId) => {
    startTraining(lesson);
  };

  return (
    <div className="overlay overlay--front" onClick={() => setPanel("none")}>
      <section className="panel zenPanel" onClick={(event) => event.stopPropagation()}>
        <header className="panel__head">
          <div>
            <div className="zenPanel__eyebrow">
              <GraduationCap size={13} /> Flight school
            </div>
            <h2 className="panel__title">Training</h2>
          </div>
          <button className="panel__close" onClick={() => setPanel("none")} aria-label="Close">
            <X size={16} />
          </button>
        </header>

        <p className="zenPanel__intro">
          Guided lessons with a live instructor line: aerobatic lessons are demonstrated first
          through the real flight model, then the aircraft is yours to repeat them with
          step-by-step corrections.
        </p>

        {training.active ? (
          <button className="zenCoordinate" onClick={() => { stopTraining(); setPanel("none"); }}>
            <Square size={18} />
            <span>
              <strong>End current lesson</strong>
              <small>{TRAINING_LESSONS.find((lesson) => lesson.id === training.lesson)?.name}</small>
            </span>
          </button>
        ) : null}

        <div className="airportList zenPanel__list">
          {TRAINING_LESSONS.map((lesson) => (
            <article className="airportRow trainingRow" key={lesson.id}>
              <div className="airportRow__identity">
                <strong>{lesson.name}</strong>
                <span>{lesson.summary}</span>
                <span className="trainingEntry">{lesson.entry}</span>
              </div>
              <div className="airportRow__actions">
                <button data-primary="true" onClick={() => begin(lesson.id)}>
                  <Play size={15} /> {lesson.demo ? "Demo & practice" : "Start lesson"}
                </button>
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
