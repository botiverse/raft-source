FROM python:3.14-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir --require-hashes --only-binary=:all: -r requirements.txt
COPY branch_proof.py archive.py benchmark.py connect_diagnostic.py erase.py erase_cold.py erasure_fence.py .
USER 65534
ENTRYPOINT ["python", "archive.py"]
